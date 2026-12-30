import { test, expect, mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionService } from "../src/service";
import {
  AutopilotService,
  PROCEED_STEER,
  RESEARCH_PROCEED_STEER,
  openPrSteer,
  epicBaseDirective,
  CI_FIX_STEER,
  CI_CAP_MESSAGE,
  CI_RUNNING_NOTE,
  AUTH_FAIL_MESSAGE,
  EMPTY_COMPLETION_STEER,
  EMPTY_COMPLETION_MESSAGE,
  CHECK_PASS_MISSING_STEER,
  CHECK_PASS_MISSING_MESSAGE,
  rebaseSteer,
  REBASE_CAP_MESSAGE,
  NUDGE_STALL_MESSAGE,
  QUEUE_CONTINUE_STEER,
} from "../src/autopilot";
import { DRAFT_PR_NOTE } from "../src/service";

// The open-PR steer for sess()'s default base branch ("main"), no draft note.
const OPEN_PR_STEER_MAIN = openPrSteer(false, "main");
import type {
  AutopilotVerdict,
  Session,
  ReviewVerdict,
  BuildQueue,
  BuildStepStatus,
} from "../src/types";
import { classifyBlocked, type BlockReason } from "../src/blocked";
import type { GitState } from "../src/forge/types";
import { OWNERSHIP_TTL_MS } from "../src/automerge-core";
import { ciStartupSteer } from "../src/ci-startup-failure";

/** Drain the microtask queue to the end. considerCi (the onGit CI-fix path) fire-and-forgets
 *  driveSteer, which bumps the step only AFTER awaiting the now-async steer — two microtask hops
 *  past onGit's synchronous return. A macrotask boundary flushes all of them deterministically. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

function sess(over: Partial<Session> = {}): Session {
  return {
    id: "s1",
    desig: "TASK-01",
    name: "t",
    prompt: "Build login",
    repoPath: "/repo",
    baseBranch: "main",
    branch: "shepherd/t",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "h",
    herdrAgentId: "term_1",
    claudeSessionId: "cs",
    model: null,
    effort: null,
    readyToMerge: false,
    mergingSince: null,
    mergingTrainId: null,
    mergeTrainPrs: null,
    mergingPrNumber: null,
    autopilotEnabled: true,
    autopilotStepCount: 0,
    autopilotPaused: false,
    autopilotComplete: false,
    autopilotQuestion: null,
    completionRepromptCount: 0,
    planGateEnabled: null,
    planPhase: null,
    autoMergeEnabled: null,
    autoMergeRebaseCount: 0,
    autoMergeRebaseHead: null,
    auto: false,
    issueNumber: null,
    sandboxApplied: null,
    sandboxDegraded: false,
    egressApplied: false,
    egressDegraded: false,
    research: false,
    epicAuthoring: false,
    landingRepair: false,
    status: "blocked",
    lastState: "blocked",
    createdAt: 0,
    updatedAt: 0,
    archivedAt: null,
    haltReason: null,
    haltedAt: null,
    manualSteps: [],
    manualStepsAckedAt: null,
    experimentId: null,
    experimentRole: null,
    spawnTerminalId: null,
    spawnAccountDir: null,
    ...over,
  };
}

function block(tail = ["Shall I start? (y/n)"]): BlockReason {
  return { shape: "awaiting-input", options: [], tail };
}

function harness(opts: {
  capacity?: () => Promise<boolean>;
  hasConversation?: (s: Session) => boolean;
  session: Session;
  verdict?: AutopilotVerdict;
  repoEnabled?: boolean;
  repoDraftMode?: boolean;
  repoMode?: "forge" | "lightweight";
  openPr?: boolean;
  paneAlive?: boolean;
  /** Pending MCP OAuth authorize URL returned by the pendingAuthUrl dep (default null = none). */
  pendingAuthUrl?: string | null;
  /** Optional deferSteer dep (SessionService.shouldDeferSteer); omit to test the optional-dep
   *  default (undefined → today's paneAlive-only behavior). */
  deferSteer?: (id: string) => Promise<boolean>;
  resumeOk?: boolean;
  steerOk?: boolean;
  fullAuto?: boolean;
  /** Cached PR snapshot returned by the prGit dep (the tick / reEngageCi source). */
  prGit?: GitState | null;
  /** Whether the session's branch has a committed diff vs base (default true = work exists). */
  hasDiff?: boolean;
  /** Latest critic verdict returned by the getReview dep (the reEngageRebase review gate). */
  review?: ReviewVerdict | null;
  /** Repo criticEnabled flag (default true, matching getRepoConfig below). */
  criticEnabled?: boolean;
  /** Repo claudeReviewSkipsCritic flag (#4147, default false). */
  claudeReviewSkipsCritic?: boolean;
  /** Max rebase steers before reEngageRebase hands back (default 5). */
  rebaseCap?: number;
  /** Injected clock (default 0) so the conflict-ownership window is deterministic. */
  now?: number;
  /** Optional awaited fresh-PR poll; receives a setter that flips what hasPr reports. */
  pollPrNow?: (setPr: (open: boolean) => void) => Promise<void>;
  /** Cap on the pollPrNow wait (default: the service's own). */
  prRecheckTimeoutMs?: number;
  /** Tool-use evidence since the last nudge (the toolUseSince dep); omit to leave the dep unset. */
  toolUseSince?: () => boolean | null;
  /** The isBackgroundBusy dep (resting with a background shell still running); omit = unset. */
  backgroundBusy?: () => boolean;
  /** The apiRetryPending dep (an API-error auto-retry is armed); omit = unset. */
  apiRetryPending?: () => boolean;
  /** The authHalted dep (last turn died on a Claude auth failure); omit = unset. */
  authHalted?: () => boolean;
  pendingQuestions?: () => Promise<boolean>;
  /** The criticReviewing dep (#3426: a critic run holds this head's CI steer); omit = unset. */
  criticReviewing?: (id: string, headSha: string) => boolean;
  /** The ciRestartHeld dep (#2863: an operator CI restart is in progress); omit = unset. */
  ciRestartHeld?: (id: string) => boolean;
  /** Repo claudeShipStewardDefer (#4146), read live; default false. */
  stewardDefer?: boolean;
  /** The session's build queue (store.getBuildQueue); default: empty + unapproved. */
  buildQueue?: BuildQueue;
}) {
  let cur = opts.session;
  let prOpen = opts.openPr ?? false;
  const setPr = (open: boolean) => (prOpen = open);
  const events: any[] = [];
  const setAutoMergeStateCalls: any[] = [];
  const classified: Array<{
    tail: string[];
    taskPrompt: string;
    label: string;
    taskSessionId: string | undefined;
  }> = [];
  let classifyCalls = 0;
  const svc = new AutopilotService({
    capacity: opts.capacity,
    hasConversation: opts.hasConversation,
    store: {
      get: () => cur,
      list: () => [cur],
      getRepoConfig: () =>
        ({
          criticEnabled: opts.criticEnabled ?? true,
          claudeReviewSkipsCritic: opts.claudeReviewSkipsCritic ?? false,
          autoAddressEnabled: false,
          autopilotEnabled: opts.repoEnabled ?? false,
          draftMode: opts.repoDraftMode ?? false,
          repoMode: opts.repoMode ?? "forge",
          claudeShipStewardDefer: opts.stewardDefer ?? false,
        }) as any,
      getBuildQueue: (id: string) =>
        opts.buildQueue ?? { sessionId: id, steps: [], approved: false },
      setAutopilotState: (
        _id: string,
        patch: {
          enabled?: boolean | null;
          stepCount?: number;
          paused?: boolean;
          complete?: boolean;
          question?: string | null;
          completionReprompt?: number;
        },
      ) => {
        cur = {
          ...cur,
          autopilotEnabled: patch.enabled === undefined ? cur.autopilotEnabled : patch.enabled,
          autopilotStepCount: patch.stepCount ?? cur.autopilotStepCount,
          autopilotPaused: patch.paused ?? cur.autopilotPaused,
          autopilotComplete: patch.complete ?? cur.autopilotComplete,
          autopilotQuestion: patch.question === undefined ? cur.autopilotQuestion : patch.question,
          completionRepromptCount: patch.completionReprompt ?? cur.completionRepromptCount,
        };
      },
      setAutoMergeState: (
        _id: string,
        patch: {
          rebaseCount?: number;
          rebaseHead?: string | null;
          rebaseSteeredAt?: number | null;
        },
      ) => {
        setAutoMergeStateCalls.push({ id: _id, patch });
        cur = {
          ...cur,
          autoMergeRebaseCount: patch.rebaseCount ?? cur.autoMergeRebaseCount,
          autoMergeRebaseHead:
            patch.rebaseHead === undefined ? cur.autoMergeRebaseHead : patch.rebaseHead,
          autoMergeRebaseSteeredAt:
            patch.rebaseSteeredAt === undefined
              ? cur.autoMergeRebaseSteeredAt
              : patch.rebaseSteeredAt,
        };
      },
    } as any,
    classify: async (tail, taskPrompt, label, taskSessionId) => {
      classifyCalls++;
      classified.push({ tail, taskPrompt, label, taskSessionId });
      return opts.verdict ?? { kind: "unknown", summary: "" };
    },
    steer: async (_id, text) => {
      events.push({ steer: text });
      return opts.steerOk ?? true;
    },
    resume: () => {
      events.push({ resume: true });
      return opts.resumeOk ?? true;
    },
    paneAlive: async () => opts.paneAlive ?? true,
    deferSteer: opts.deferSteer,
    readTail: async () => ["finished, nothing else"],
    pendingAuthUrl: async () => opts.pendingAuthUrl ?? null,
    pendingQuestions: opts.pendingQuestions,
    hasPr: () => prOpen,
    hasDiff: async () => opts.hasDiff ?? true,
    openLocalPr: async (id) => {
      events.push({ openLocalPr: id });
    },
    prGit: () => opts.prGit ?? null,
    fullAuto: () => opts.fullAuto ?? false,
    getReview: () => opts.review ?? null,
    refreshPr: (id) => events.push({ refreshPr: id }),
    pollPrNow: opts.pollPrNow
      ? (id) => {
          events.push({ pollPrNow: id });
          return opts.pollPrNow!(setPr);
        }
      : undefined,
    prRecheckTimeoutMs: opts.prRecheckTimeoutMs,
    onPause: (id, q) => events.push({ pause: id, q }),
    onComplete: (id, summary) => events.push({ complete: id, summary }),
    onState: (id) => events.push({ state: id }),
    stepCap: 10,
    toolUseSince: opts.toolUseSince,
    isBackgroundBusy: opts.backgroundBusy,
    apiRetryPending: opts.apiRetryPending,
    authHalted: opts.authHalted,
    criticReviewing: opts.criticReviewing,
    ciRestartHeld: opts.ciRestartHeld,
    rebaseCap: opts.rebaseCap ?? 5,
    now: () => opts.now ?? 0,
  });
  return {
    svc,
    events,
    state: () => cur,
    mergeStateCalls: setAutoMergeStateCalls,
    classifyCount: () => classifyCalls,
    classified,
  };
}

test("classifier receives the exact triggering task session id", async () => {
  const h = harness({
    session: sess({ id: "task-session-1727" }),
    verdict: { kind: "gate", summary: "asking to start" },
  });

  await h.svc.onBlock("task-session-1727", block());

  expect(h.classified).toHaveLength(1);
  expect(h.classified[0]?.taskSessionId).toBe("task-session-1727");
});

test("gate verdict → proceed steer + step++", async () => {
  const h = harness({ session: sess(), verdict: { kind: "gate", summary: "asking to start" } });
  await h.svc.onBlock("s1", block());
  expect(h.events).toContainEqual({ steer: PROCEED_STEER });
  expect(h.state().autopilotStepCount).toBe(1);
  expect(h.state().autopilotPaused).toBe(false);
});

test("finished verdict → open-PR steer", async () => {
  const h = harness({ session: sess(), verdict: { kind: "finished", summary: "done, no PR" } });
  await h.svc.onBlock("s1", block(["I'm done."]));
  expect(h.events).toContainEqual({ steer: OPEN_PR_STEER_MAIN });
  expect(h.state().autopilotStepCount).toBe(1);
});

test("finished verdict in lightweight repo → openLocalPr, no gh-pr-create steer", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "finished", summary: "done, no PR" },
    repoMode: "lightweight",
  });
  await h.svc.onBlock("s1", block(["I'm done."]));
  expect(h.events).toContainEqual({ openLocalPr: "s1" });
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  // no PTY steer landed → step count unchanged (server-side barrier, not a steer)
  expect(h.state().autopilotStepCount).toBe(0);
});

test("finished verdict in forge repo → openPrSteer, never openLocalPr", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "finished", summary: "done, no PR" },
    repoMode: "forge",
  });
  await h.svc.onBlock("s1", block(["I'm done."]));
  expect(h.events).toContainEqual({ steer: OPEN_PR_STEER_MAIN });
  expect(h.events.some((e) => "openLocalPr" in e)).toBe(false);
});

test("finished verdict: fresh PR poll finds the just-opened PR → no open-PR steer", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "finished", summary: "opened PR" },
    pollPrNow: async (setPr) => setPr(true), // the agent's `gh pr create` lands in the fresh poll
  });
  await h.svc.onBlock("s1", block(["I opened PR #7."]));
  expect(h.events).toContainEqual({ pollPrNow: "s1" });
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(0);
});

test("finished verdict: fresh PR poll still finds no PR → open-PR steer", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "finished", summary: "done, no PR" },
    pollPrNow: async () => {},
  });
  await h.svc.onBlock("s1", block(["I'm done."]));
  expect(h.events).toContainEqual({ pollPrNow: "s1" });
  expect(h.events).toContainEqual({ steer: OPEN_PR_STEER_MAIN });
});

test("finished verdict: a failed fresh PR poll fails open → open-PR steer", async () => {
  const warn = mock(() => {});
  const orig = console.warn;
  console.warn = warn;
  try {
    const h = harness({
      session: sess(),
      verdict: { kind: "finished", summary: "done, no PR" },
      pollPrNow: async () => {
        throw new Error("gh down");
      },
    });
    await h.svc.onBlock("s1", block(["I'm done."]));
    expect(h.events).toContainEqual({ steer: OPEN_PR_STEER_MAIN });
    expect(warn).toHaveBeenCalled();
  } finally {
    console.warn = orig;
  }
});

test("finished verdict: a hung fresh PR poll is capped → open-PR steer", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "finished", summary: "done, no PR" },
    pollPrNow: () => new Promise<void>(() => {}), // never settles
    prRecheckTimeoutMs: 5,
  });
  await h.svc.onBlock("s1", block(["I'm done."]));
  expect(h.events).toContainEqual({ steer: OPEN_PR_STEER_MAIN });
});

test("finished verdict: session paused during the fresh PR poll → no steer", async () => {
  const h: ReturnType<typeof harness> = harness({
    session: sess(),
    verdict: { kind: "finished", summary: "done, no PR" },
    pollPrNow: async () => {
      h.svc["deps"].store.setAutopilotState("s1", { paused: true });
    },
  });
  await h.svc.onBlock("s1", block(["I'm done."]));
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("finished verdict: a second turn-end during the fresh PR poll can't double-steer", async () => {
  let release!: () => void;
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "finished", summary: "done, no PR" },
    pollPrNow: () => new Promise<void>((r) => (release = r)),
  });
  const first = h.svc.onDone("s1");
  await flush(); // first is now parked on the fresh PR poll
  await h.svc.onDone("s1"); // second turn-end edge
  expect(h.classifyCount()).toBe(1);
  release();
  await first;
  expect(h.events.filter((e) => "steer" in e)).toHaveLength(1);
});

test("openPrSteer carries an explicit --base for the session's base branch", () => {
  expect(openPrSteer(false, "epic/9-x")).toContain("gh pr create --base epic/9-x");
  expect(openPrSteer(false, "main")).toContain("gh pr create --base main");
});

test("openPrSteer requires local verification before commit/push/PR", () => {
  const steer = openPrSteer(false, "main");
  expect(steer).toContain("Before committing");
  expect(steer).toContain("lint/check/test");
});

test("open-PR and CI-fix steers ask for a rebase onto the base before pushing", () => {
  expect(openPrSteer(false, "epic/9-x")).toContain("rebase onto origin/epic/9-x");
  expect(CI_FIX_STEER).toContain("rebase onto your PR's base branch");
  expect(CI_FIX_STEER).toContain("--force-with-lease");
  // #2852: one-shot reads only — Shepherd reports the new run's result.
  expect(CI_FIX_STEER).toContain("never `--watch`");
  expect(CI_FIX_STEER).toContain("Shepherd tells you when CI finishes");
});

test("openPrSteer(false, ...) omits the draft note", () => {
  expect(openPrSteer(false, "main")).not.toContain(DRAFT_PR_NOTE);
});

test("openPrSteer(true, ...) appends the draft note", () => {
  const steer = openPrSteer(true, "main");
  expect(steer).toContain("gh pr create --base main");
  expect(steer).toContain(DRAFT_PR_NOTE);
});

test("epicBaseDirective names the integration branch + --base", () => {
  const d = epicBaseDirective("epic/9-x");
  expect(d).toContain("gh pr create --base epic/9-x");
  expect(d).toContain("epic/9-x");
});

test("finished verdict + draftMode=true → open-PR steer includes draft note", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "finished", summary: "done" },
    repoDraftMode: true,
  });
  await h.svc.onBlock("s1", block(["I'm done."]));
  const steerEv = h.events.find((e) => "steer" in e);
  expect(steerEv).toBeDefined();
  expect(steerEv.steer).toContain(DRAFT_PR_NOTE);
});

test("finished verdict + draftMode=false → open-PR steer equals OPEN_PR_STEER_MAIN", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "finished", summary: "done" },
    repoDraftMode: false,
  });
  await h.svc.onBlock("s1", block(["I'm done."]));
  expect(h.events).toContainEqual({ steer: OPEN_PR_STEER_MAIN });
});

test("complete verdict → markComplete + onComplete, no steer, not paused", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "complete", summary: "Created issue #345." },
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.events).toContainEqual({ complete: "s1", summary: "Created issue #345." });
  expect(h.state().autopilotComplete).toBe(true);
  expect(h.state().autopilotPaused).toBe(false);
  expect(h.state().autopilotQuestion).toBe("Created issue #345.");
});

test("complete verdict with empty summary → COMPLETE_MESSAGE fallback", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "complete", summary: "" },
  });
  await h.svc.onDone("s1");
  const ev = h.events.find((e) => "complete" in e);
  expect(ev.summary).toContain("task complete");
  expect(h.state().autopilotComplete).toBe(true);
});

test("onDone while background-busy → refreshPr kicked, no classify, no steer", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "finished", summary: "done" },
    backgroundBusy: () => true,
  });
  await h.svc.onDone("s1");
  expect(h.classifyCount()).toBe(0);
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.events).toContainEqual({ refreshPr: "s1" });
});

test("onDone while an API-error retry is pending → no classify, no steer", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "question", summary: "API error" },
    apiRetryPending: () => true,
  });
  await h.svc.onDone("s1");
  expect(h.classifyCount()).toBe(0);
  expect(h.events.some((e) => "steer" in e || "pause" in e)).toBe(false);
});

test("onDone after a Claude auth failure → auth hand-back, no classify, no steer (#4260)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "finished", summary: "done" },
    authHalted: () => true,
  });
  await h.svc.onDone("s1");
  expect(h.classifyCount()).toBe(0);
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.events).toContainEqual({ pause: "s1", q: AUTH_FAIL_MESSAGE });
  expect(h.state().autopilotPaused).toBe(true);
});

test("auth hand-back is a guard pause: red CI does not re-engage it", async () => {
  const h = harness({
    session: sess({ status: "done", autopilotPaused: true, autopilotQuestion: AUTH_FAIL_MESSAGE }),
    repoEnabled: true,
    authHalted: () => true,
  });
  h.svc.onGit("s1", {
    kind: "github",
    state: "open",
    checks: "failure",
    headSha: "sha1",
    number: 7,
    deployConfigured: false,
  });
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("auth failure on a session without autopilot → no pause", async () => {
  const h = harness({
    session: sess({ status: "done", autopilotEnabled: null }),
    repoEnabled: false,
    verdict: { kind: "finished", summary: "done" },
    authHalted: () => true,
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => "pause" in e)).toBe(false);
});

test("onDone with no API-error retry pending → classifies as usual", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "finished", summary: "done" },
    apiRetryPending: () => false,
  });
  await h.svc.onDone("s1");
  expect(h.classifyCount()).toBe(1);
});

test("onDone once the background shell is gone → classifies as usual", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "finished", summary: "done" },
    backgroundBusy: () => false,
  });
  await h.svc.onDone("s1");
  expect(h.classifyCount()).toBe(1);
});

test("already complete → no re-classify (terminal)", async () => {
  const h = harness({
    session: sess({ autopilotComplete: true }),
    verdict: { kind: "gate", summary: "x" },
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => "steer" in e || "complete" in e)).toBe(false);
});

test("onStatus running after complete clears it + resets steps", async () => {
  const h = harness({ session: sess({ autopilotComplete: true, autopilotStepCount: 4 }) });
  h.svc.onStatus("s1", "running");
  expect(h.state().autopilotComplete).toBe(false);
  expect(h.state().autopilotQuestion).toBeNull();
  expect(h.state().autopilotStepCount).toBe(0);
});

test("question verdict → pause + onPause, no steer", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "question", summary: "Which auth provider?" },
  });
  await h.svc.onBlock("s1", block(["Use OAuth or passwords?"]));
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.events).toContainEqual({ pause: "s1", q: "Which auth provider?" });
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.state().autopilotQuestion).toBe("Which auth provider?");
});

test("unknown verdict → pause (bias to surface)", async () => {
  const h = harness({ session: sess(), verdict: { kind: "unknown", summary: "" } });
  await h.svc.onBlock("s1", block());
  expect(h.state().autopilotPaused).toBe(true);
});

// ── approved build queue in flight (#4563) ───────────────────────────────────

function queue(approved: boolean, ...statuses: BuildStepStatus[]): BuildQueue {
  return {
    sessionId: "s1",
    approved,
    steps: statuses.map((status, position) => ({
      id: `q${position}`,
      title: `step ${position}`,
      detail: "",
      status,
      position,
    })),
  };
}

const STATUS_ONLY: AutopilotVerdict = { kind: "unknown", summary: "step 1 done, step 2 active" };

for (const inFlight of ["pending", "active"] as const) {
  test(`unknown + approved queue with a ${inFlight} step, no PR → queue-continue nudge`, async () => {
    const h = harness({
      session: sess(),
      verdict: STATUS_ONLY,
      buildQueue: queue(true, "done", inFlight),
    });
    await h.svc.onBlock("s1", block());
    expect(h.events).toContainEqual({ steer: QUEUE_CONTINUE_STEER });
    expect(h.state().autopilotPaused).toBe(false);
    expect(h.state().autopilotStepCount).toBe(1);
  });
}

test("unknown + approved queue with every step done/skipped → pause", async () => {
  const h = harness({
    session: sess(),
    verdict: STATUS_ONLY,
    buildQueue: queue(true, "done", "skipped"),
  });
  await h.svc.onBlock("s1", block());
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotPaused).toBe(true);
});

test("unknown + unapproved queue with pending steps → pause", async () => {
  const h = harness({
    session: sess(),
    verdict: STATUS_ONLY,
    buildQueue: queue(false, "pending", "pending"),
  });
  await h.svc.onBlock("s1", block());
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotPaused).toBe(true);
});

test("question + approved queue in flight → still pauses", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "question", summary: "Which auth provider?" },
    buildQueue: queue(true, "active", "pending"),
  });
  await h.svc.onBlock("s1", block());
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotQuestion).toBe("Which auth provider?");
});

test("fruitless queue-continue nudges still hand back", async () => {
  const h = harness({
    session: sess(),
    verdict: STATUS_ONLY,
    buildQueue: queue(true, "active", "pending"),
    toolUseSince: () => false,
  });
  for (let i = 0; i < 3; i++) await h.svc.onBlock("s1", block());
  expect(h.events.filter((e) => "steer" in e)).toHaveLength(2);
  expect(h.state().autopilotQuestion).toBe(NUDGE_STALL_MESSAGE);
});

test("menu shape never classifies or steers (always surfaces as-is)", async () => {
  const h = harness({ session: sess(), verdict: { kind: "gate", summary: "x" } });
  await h.svc.onBlock("s1", { shape: "menu", options: [{ label: "Yes", send: "1" }], tail: [] });
  expect(h.events.length).toBe(0);
  expect(h.state().autopilotStepCount).toBe(0);
});

test("a demoted menu never classifies or steers (#2281)", async () => {
  // classifyBlocked shapes a chrome-less numbered run as awaiting-input, which IS steerable —
  // but steering types text + Enter, and a real dialog caught mid-paint would take that Enter as
  // an answer to its highlighted option. Stands down and surfaces, like the menu it came from.
  const h = harness({ session: sess(), verdict: { kind: "gate", summary: "x" } });
  await h.svc.onBlock(
    "s1",
    block(["Both parts are covered:", "1. Backlog counter — …", "2. Circuit-breaker — …"]),
  );
  expect(h.classified).toHaveLength(0);
  expect(h.events.length).toBe(0);
  expect(h.state().autopilotStepCount).toBe(0);
});

test("a dialog taller than the tail never classifies or steers without a hook (#3654)", async () => {
  const tall = readFileSync(
    join(import.meta.dir, "fixtures", "fullscreen", "tall-ask-dialog.txt"),
    "utf8",
  );
  const permission = tall.replace(
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
    "Esc to cancel · Tab to amend",
  );
  for (const pane of [tall, permission]) {
    const h = harness({ session: sess(), verdict: { kind: "gate", summary: "x" } });
    await h.svc.onBlock("s1", classifyBlocked(pane));
    expect(h.classified).toHaveLength(0);
    expect(h.events.length).toBe(0);
    expect(h.state().autopilotStepCount).toBe(0);
  }
});

test("an awaiting-input tail with no numbered run still steers (#2281 guard is narrow)", async () => {
  const h = harness({ session: sess(), verdict: { kind: "gate", summary: "asking to start" } });
  await h.svc.onBlock("s1", block(["Shall I start?", "❯"]));
  expect(h.classified).toHaveLength(1);
  expect(h.events).toContainEqual({ steer: PROCEED_STEER });
});

test("a yes-no prompt is still steered when its tail holds a numbered list (#2281)", async () => {
  const h = harness({ session: sess(), verdict: { kind: "gate", summary: "asking to start" } });
  await h.svc.onBlock("s1", {
    shape: "yes-no",
    options: [],
    tail: ["1. rebase onto main", "2. re-run CI", "Continue? (y/n)"],
  });
  expect(h.classified).toHaveLength(1);
  expect(h.events).toContainEqual({ steer: PROCEED_STEER });
});

test("disabled (repo off, no override) → no-op", async () => {
  const h = harness({
    session: sess({ autopilotEnabled: null }),
    repoEnabled: false,
    verdict: { kind: "gate", summary: "x" },
  });
  await h.svc.onBlock("s1", block());
  expect(h.events.length).toBe(0);
});

test("session override on beats repo off", async () => {
  const h = harness({
    session: sess({ autopilotEnabled: true }),
    repoEnabled: false,
    verdict: { kind: "gate", summary: "x" },
  });
  await h.svc.onBlock("s1", block());
  expect(h.state().autopilotStepCount).toBe(1);
});

test("session override off beats repo on", async () => {
  const h = harness({
    session: sess({ autopilotEnabled: false }),
    repoEnabled: true,
    verdict: { kind: "gate", summary: "x" },
  });
  await h.svc.onBlock("s1", block());
  expect(h.events.length).toBe(0);
});

test("the Operator Assistant is never classified, steered or re-engaged — even with autopilot forced on", async () => {
  // Its row is created with autopilot off; force every gate open (an override flipped through the
  // API, full-auto, a red open PR) so only the assistant predicate can stand it down.
  const assistant = sess({
    operatorAssistant: true,
    repoPath: "/assistant",
    worktreePath: "/assistant",
    branch: null,
    baseBranch: "",
    isolated: false,
    planGateEnabled: false,
    autopilotEnabled: true,
    status: "idle",
  });
  const h = harness({
    session: assistant,
    repoEnabled: true,
    verdict: { kind: "gate", summary: "x" },
    fullAuto: true,
    prGit: {
      kind: "github",
      state: "open",
      number: 1,
      checks: "failure",
      headSha: "h1",
      deployConfigured: false,
    },
  });
  await h.svc.handle({
    kind: "status",
    status: "done",
    snapshot: { id: "s1", session: assistant },
  });
  await h.svc.onBlock("s1", block());
  await h.svc.tick();
  await flush();
  expect(h.classifyCount()).toBe(0);
  expect(h.events).toEqual([]);
});

test("a shelved session is never classified, steered or re-engaged — even with autopilot forced on", async () => {
  const h = harness({
    session: sess({ shelved: true, autopilotEnabled: true, status: "idle" }),
    repoEnabled: true,
    verdict: { kind: "gate", summary: "x" },
    fullAuto: true,
  });
  await h.svc.handle({
    kind: "status",
    status: "done",
    snapshot: { id: "s1", session: sess({ shelved: true, autopilotEnabled: true }) },
  });
  await h.svc.onBlock("s1", block());
  await h.svc.tick();
  await flush();
  expect(h.classifyCount()).toBe(0);
  expect(h.events).toEqual([]);
});

test("a usage-paused session is never classified, steered or re-engaged — even with autopilot forced on", async () => {
  const h = harness({
    session: sess({
      usagePause: {
        phase: "paused" as const,
        since: 1,
        resumeAt: 2,
        stopPct: 80,
        windows: ["week" as const],
        stopSteerSent: true,
      },
      autopilotEnabled: true,
      status: "idle",
    }),
    repoEnabled: true,
    verdict: { kind: "gate", summary: "x" },
    fullAuto: true,
  });
  await h.svc.handle({
    kind: "status",
    status: "done",
    snapshot: {
      id: "s1",
      session: sess({
        usagePause: {
          phase: "paused" as const,
          since: 1,
          resumeAt: 2,
          stopPct: 80,
          windows: ["week" as const],
          stopSteerSent: true,
        },
        autopilotEnabled: true,
      }),
    },
  });
  await h.svc.onBlock("s1", block());
  await h.svc.tick();
  await flush();
  expect(h.classifyCount()).toBe(0);
  expect(h.events).toEqual([]);
});

test("merge-train driver (override off, repo on) is never classified or steered", async () => {
  // A merge-train driver is created with autopilotEnabled:false even though the repo
  // default is on — neither a finished turn nor a steerable block may steer it elsewhere.
  const h = harness({
    session: sess({ autopilotEnabled: false }),
    repoEnabled: true,
    verdict: { kind: "gate", summary: "x" },
  });
  await h.svc.onDone("s1");
  await h.svc.onBlock("s1", block(["I'm done."]));
  // The disabled driver is never classified and never steered (onDone may emit a benign
  // refreshPr kick, so assert on the classifier + steer rather than zero events).
  expect(h.classifyCount()).toBe(0);
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("any PR (open/merged/closed) → autopilot stands down", async () => {
  // hasPr is true for a PR in ANY state — open is the critic's territory, merged/closed mean
  // the pre-PR mission is over; autopilot must never steer such a session to open another PR.
  const h = harness({ session: sess(), openPr: true, verdict: { kind: "finished", summary: "x" } });
  await h.svc.onBlock("s1", block());
  expect(h.events.length).toBe(0);
  await h.svc.onDone("s1"); // even the finished-no-PR path stands down once a PR exists
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("already paused → no re-classify", async () => {
  const h = harness({
    session: sess({ autopilotPaused: true }),
    verdict: { kind: "gate", summary: "x" },
  });
  await h.svc.onBlock("s1", block());
  expect(h.events.length).toBe(0);
});

test("step at cap → pause instead of steering", async () => {
  const h = harness({
    session: sess({ autopilotStepCount: 10 }),
    verdict: { kind: "gate", summary: "x" },
  });
  await h.svc.onBlock("s1", block());
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotPaused).toBe(true);
});

test("steer that doesn't land → no step++", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "gate", summary: "x" },
    steerOk: false,
  });
  await h.svc.onBlock("s1", block());
  expect(h.state().autopilotStepCount).toBe(0);
});

test("onDone kicks a PR refresh before classifying (catch a just-opened PR)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "finished", summary: "x" },
  });
  await h.svc.onDone("s1");
  expect(h.events).toContainEqual({ refreshPr: "s1" });
});

test("finished + dead pane → resume then steer", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "finished", summary: "done" },
    paneAlive: false,
    resumeOk: true,
  });
  await h.svc.onDone("s1");
  expect(h.events).toContainEqual({ resume: true });
  expect(h.events).toContainEqual({ steer: OPEN_PR_STEER_MAIN });
});

test("finished + live pane but deferSteer true (herdr-restored account husk) → resume then steer", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "finished", summary: "done" },
    paneAlive: true, // pane IS live — only deferSteer forces the resume() detour (Locus B re-drive)
    deferSteer: async () => true,
    resumeOk: true,
  });
  await h.svc.onDone("s1");
  expect(h.events).toContainEqual({ resume: true });
  expect(h.events).toContainEqual({ steer: OPEN_PR_STEER_MAIN });
});

test("finished + live pane + deferSteer false → steers directly, no resume (unchanged)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "finished", summary: "done" },
    paneAlive: true,
    deferSteer: async () => false,
  });
  await h.svc.onDone("s1");
  expect(h.events).not.toContainEqual({ resume: true });
  expect(h.events).toContainEqual({ steer: OPEN_PR_STEER_MAIN });
});

test("onStatus running after pause clears pause + resets steps", async () => {
  const h = harness({ session: sess({ autopilotPaused: true, autopilotStepCount: 5 }) });
  h.svc.onStatus("s1", "running");
  expect(h.state().autopilotPaused).toBe(false);
  expect(h.state().autopilotQuestion).toBeNull();
  expect(h.state().autopilotStepCount).toBe(0);
});

test("onStatus running after pause resets autoMergeRebaseCount (operator intervention)", () => {
  const h = harness({
    session: sess({ autopilotPaused: true, autopilotStepCount: 3, autoMergeRebaseCount: 4 }),
  });
  h.svc.onStatus("s1", "running");
  expect(h.mergeStateCalls).toContainEqual({
    id: "s1",
    patch: { rebaseCount: 0, rebaseHead: null, rebaseSteeredAt: null },
  });
  expect(h.state().autoMergeRebaseCount).toBe(0);
});

test("onStatus running when not paused is a no-op (doesn't reset the cap)", async () => {
  const h = harness({ session: sess({ autopilotPaused: false, autopilotStepCount: 5 }) });
  h.svc.onStatus("s1", "running");
  expect(h.state().autopilotStepCount).toBe(5);
});

test("onPrOpen resets steps + clears pause (handoff)", async () => {
  const h = harness({ session: sess({ autopilotPaused: true, autopilotStepCount: 7 }) });
  h.svc.onPrOpen("s1");
  expect(h.state().autopilotStepCount).toBe(0);
  expect(h.state().autopilotPaused).toBe(false);
});

test("onState fired after question verdict pause", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "question", summary: "Which auth provider?" },
  });
  await h.svc.onBlock("s1", block());
  expect(h.events).toContainEqual({ state: "s1" });
});

test("onState fired after onStatus clears a pause", () => {
  const h = harness({ session: sess({ autopilotPaused: true }) });
  h.svc.onStatus("s1", "running");
  expect(h.events).toContainEqual({ state: "s1" });
});

test("onState fired after onPrOpen handoff clear", () => {
  const h = harness({ session: sess({ autopilotPaused: true, autopilotStepCount: 3 }) });
  h.svc.onPrOpen("s1");
  expect(h.events).toContainEqual({ state: "s1" });
});

test("full-auto: stays eligible after PR exists (keeps unblocking gates)", async () => {
  const steer = mock(async () => true);
  const ap = harness({
    session: sess(),
    openPr: true,
    fullAuto: true,
    verdict: { kind: "gate", summary: "" },
    steerOk: true,
  });
  // Swap out the steer so we can count calls directly
  (ap.svc as any).deps.steer = steer;
  await ap.svc.onBlock("s1", { shape: "yes-no", options: [], tail: [] } as any);
  expect(steer.mock.calls.length).toBe(1);
});

test("non-full-auto: still stands down once a PR exists", async () => {
  const steer = mock(async () => true);
  const ap = harness({
    session: sess(),
    openPr: true,
    fullAuto: false,
    verdict: { kind: "gate", summary: "" },
    steerOk: true,
  });
  (ap.svc as any).deps.steer = steer;
  await ap.svc.onBlock("s1", { shape: "yes-no", options: [], tail: [] } as any);
  expect(steer.mock.calls.length).toBe(0);
});

test("full-auto: a 'finished' verdict with a PR does NOT re-steer open-a-PR", async () => {
  const steer = mock(async () => true);
  const ap = harness({
    session: sess({ status: "done" }),
    openPr: true,
    fullAuto: true,
    verdict: { kind: "finished", summary: "" },
    steerOk: true,
  });
  (ap.svc as any).deps.steer = steer;
  await ap.svc.onDone("s1");
  expect(steer.mock.calls.length).toBe(0);
});

test("re-entrant onBlock during an in-flight classify spawns + steers only once", async () => {
  // The exact spot the plan was broken: a second event for the same session while the
  // first classify is still awaiting must be dropped by the `pending` guard.
  let release!: (v: AutopilotVerdict) => void;
  const inflight = new Promise<AutopilotVerdict>((r) => (release = r));
  let classifyCalls = 0;
  let cur = sess();
  const events: any[] = [];
  const svc = new AutopilotService({
    store: {
      get: () => cur,
      getRepoConfig: () => ({ autopilotEnabled: false }) as any,
      setAutopilotState: (_id: string, patch: any) => {
        cur = {
          ...cur,
          autopilotStepCount: patch.stepCount ?? cur.autopilotStepCount,
          autopilotPaused: patch.paused ?? cur.autopilotPaused,
          autopilotQuestion: patch.question === undefined ? cur.autopilotQuestion : patch.question,
        };
      },
    } as any,
    classify: () => {
      classifyCalls++;
      return inflight;
    },
    steer: async (_id, t) => {
      events.push({ steer: t });
      return true;
    },
    resume: () => true,
    paneAlive: async () => true,
    readTail: async () => [],
    pendingAuthUrl: async () => null,
    hasPr: () => false,
    hasDiff: async () => true,
    openLocalPr: async () => {},
    prGit: () => null,
    fullAuto: () => false,
    getReview: () => null,
    onPause: () => {},
    stepCap: 10,
  });
  const first = svc.onBlock("s1", block()); // enters, suspends on classify
  await svc.onBlock("s1", block()); // pending guard → no second classify
  release({ kind: "gate", summary: "x" });
  await first;
  expect(classifyCalls).toBe(1);
  expect(events.filter((e) => "steer" in e).length).toBe(1);
});

// ───────────────────────── CI-red recovery (onGit) ─────────────────────────
// The post-PR dead zone: once a PR is open the critic owns review, but it only runs
// on green CI (review.ts) and pre-PR autopilot has stood down (hasPr). A PR sitting on
// red CI is steered by nobody. onGit closes that gap: open + checks "failure" → drive
// the task agent to fix the failing checks (dedup per head, step-capped).
function git(over: Partial<GitState> = {}): GitState {
  return {
    kind: "github",
    state: "open",
    checks: "failure",
    headSha: "sha1",
    number: 7,
    deployConfigured: false,
    ...over,
  };
}

test("open PR + failing CI → CI-fix steer + step++", async () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true });
  h.svc.onGit("s1", git());
  await flush(); // driveSteer bumps a couple microtasks after the sync onGit returns
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
  expect(h.state().autopilotStepCount).toBe(1);
});

test("same failing head is nudged only once", async () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true });
  h.svc.onGit("s1", git({ headSha: "sha1" }));
  await flush();
  h.svc.onGit("s1", git({ headSha: "sha1" })); // next poll, same red head
  await flush();
  expect(h.events.filter((e) => "steer" in e).length).toBe(1);
  expect(h.state().autopilotStepCount).toBe(1);
});

test("a rerun that goes red again on the same head re-steers once it was seen non-red", async () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true });
  h.svc.onGit("s1", git({ headSha: "sha1" }));
  await flush();
  h.svc.onGit("s1", git({ headSha: "sha1", checks: "pending" })); // agent re-ran the failed job
  h.svc.onGit("s1", git({ headSha: "sha1" })); // ...and it failed again
  await flush();
  expect(h.events.filter((e) => e.steer === CI_FIX_STEER)).toHaveLength(2);
  expect(h.state().autopilotStepCount).toBe(2);
});

test("a headless non-red sample does not re-arm the same-head dedup", async () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true });
  h.svc.onGit("s1", git({ headSha: "sha1" }));
  await flush();
  h.svc.onGit("s1", git({ headSha: undefined, checks: "pending" })); // REST-fallback sample
  h.svc.onGit("s1", git({ headSha: "sha1" }));
  await flush();
  expect(h.events.filter((e) => e.steer === CI_FIX_STEER)).toHaveLength(1);
});

test("a new failing head (agent pushed a fix that still fails) re-steers", async () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true });
  h.svc.onGit("s1", git({ headSha: "sha1" }));
  await flush();
  h.svc.onGit("s1", git({ headSha: "sha2" }));
  await flush();
  expect(h.events.filter((e) => "steer" in e).length).toBe(2);
  expect(h.state().autopilotStepCount).toBe(2);
});

test("green CI never triggers a CI-fix steer", () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true });
  h.svc.onGit("s1", git({ checks: "success" }));
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("pending CI never triggers a CI-fix steer", () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true });
  h.svc.onGit("s1", git({ checks: "pending" }));
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("CI-fix recovery is gated by autopilot enablement", () => {
  const h = harness({ session: sess({ autopilotEnabled: null }), repoEnabled: false });
  h.svc.onGit("s1", git());
  expect(h.events.length).toBe(0);
});

test("a guard-paused session is not CI-steered (already handed to the operator)", () => {
  const h = harness({
    session: sess({ status: "done", autopilotPaused: true, autopilotQuestion: CI_CAP_MESSAGE }),
    repoEnabled: true,
  });
  h.svc.onGit("s1", git());
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("CI-fix recovery resumes a dead pane before steering", async () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true, paneAlive: false });
  h.svc.onGit("s1", git());
  // driveSteer awaits the async paneAlive + resume on the dead-pane path; flush so the
  // fire-and-forget steer lands before asserting.
  await flush();
  expect(h.events).toContainEqual({ resume: true });
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
});

test("step cap stops CI-fix thrash and pauses to the operator", async () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true });
  // The session starts at step 0; each distinct red head burns one step (the red CI skips the
  // onPrOpen handoff, so there's no budget reset). With stepCap 10, the 11th distinct failing
  // head surfaces (pauses) instead of steering. Flush after each poll so the (async) bump from
  // poll N is visible to the cap check at poll N+1 — the production polls are seconds apart.
  for (let i = 0; i <= 10; i++) {
    h.svc.onGit("s1", git({ headSha: "sha" + i }));
    await flush();
  }
  expect(h.events.filter((e) => "steer" in e).length).toBe(10);
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.events).toContainEqual({ pause: "s1", q: CI_CAP_MESSAGE });
});

test("a green PR-open hands off to the critic (clears a stale pause + resets budget)", () => {
  const h = harness({ session: sess({ autopilotStepCount: 4 }), repoEnabled: true });
  h.svc.onGit("s1", git({ checks: "success" }));
  expect(h.state().autopilotStepCount).toBe(0);
});

test("a deliberate pause survives a PR-open handoff (in-memory openSeen lost on restart)", () => {
  // After a restart openSeen is empty, so the first poll of an already-open green PR re-enters
  // the handoff. An operator's pause (or a CI-fix cap pause whose CI since went green) must NOT
  // be silently cleared and the session re-engaged.
  const h = harness({
    session: sess({ autopilotPaused: true, autopilotStepCount: 7 }),
    repoEnabled: true,
  });
  h.svc.onGit("s1", git({ checks: "success" }));
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.state().autopilotStepCount).toBe(7);
});

test("handoff reset fires once per PR-open, not every poll (preserves CI-fix budget)", async () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true });
  h.svc.onGit("s1", git({ checks: "success", headSha: "sha1" })); // open transition → reset
  h.svc.onGit("s1", git({ checks: "failure", headSha: "sha1" })); // red → step 1
  await flush(); // let the (async) bump land before the next same-head poll
  h.svc.onGit("s1", git({ checks: "failure", headSha: "sha1" })); // same red head, no reset, no re-steer
  expect(h.state().autopilotStepCount).toBe(1);
});

test("PR closing/merging clears CI dedup so a reopened red head can re-steer", async () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true });
  h.svc.onGit("s1", git({ headSha: "sha1" })); // steer 1
  h.svc.onGit("s1", git({ state: "merged", checks: "success" })); // clears dedup + openSeen
  h.svc.onGit("s1", git({ headSha: "sha1" })); // open again, same head → steer 2
  await flush(); // the steers land after the async paneAlive check
  expect(h.events.filter((e) => "steer" in e).length).toBe(2);
});

test("eligible() returns null while planPhase === 'planning' (autopilot suppressed)", async () => {
  // A grilling/planning session: autopilot enabled, not paused/complete, no PR. The plan gate
  // owns it until released into execution — autopilot must NOT classify its stop or steer it.
  let classified = false;
  const h = harness({
    session: sess({ planPhase: "planning", status: "done" }),
    repoEnabled: true,
    verdict: { kind: "finished", summary: "x" },
  });
  (h.svc as any).deps.classify = async () => {
    classified = true;
    return { kind: "finished", summary: "x" };
  };
  await h.svc.onDone("s1");
  expect(classified).toBe(false); // never classified
  expect(h.events.some((e) => "steer" in e)).toBe(false); // never steered
});

test("eligible() stands down while the session waits for the heavy-check slot (#3181)", async () => {
  // The agent was told to keep working or end its turn; Shepherd steers it when the slot frees.
  // Its turn end is not a stall — classifying it would steer "continue" into a re-queue loop.
  let classified = false;
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    verdict: { kind: "finished", summary: "x" },
  });
  (h.svc as any).deps.classify = async () => {
    classified = true;
    return { kind: "finished", summary: "x" };
  };
  (h.svc as any).deps.heavySlotWaiting = (id: string) => id === "s1";
  await h.svc.onDone("s1");
  expect(classified).toBe(false);
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  (h.svc as any).deps.heavySlotWaiting = () => false;
  await h.svc.onDone("s1");
  expect(classified).toBe(true); // positive control: no longer waiting → classified as usual
});

test("eligible() stands down a Codex session without conversation identity", async () => {
  // Missing provenance must not classify or steer, even with Autopilot enabled.
  let classified = false;
  const h = harness({
    session: sess({ agentProvider: "codex", isolated: false, status: "done" }),
    repoEnabled: true,
    verdict: { kind: "finished", summary: "x" },
  });
  (h.svc as any).deps.classify = async () => {
    classified = true;
    return { kind: "finished", summary: "x" };
  };
  await h.svc.onDone("s1");
  expect(classified).toBe(false);
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("eligible() drives an ISOLATED codex session normally (positive control)", async () => {
  // Same as above but isolated: the guard does not fire, so onDone classifies + steers.
  const h = harness({
    session: sess({
      agentProvider: "codex",
      providerSessionId: "codex-pinned",
      codexLaunchId: "launch-test",
      isolated: true,
      status: "done",
    }),
    repoEnabled: true,
    verdict: { kind: "finished", summary: "done" },
  });
  await h.svc.onDone("s1");
  expect(h.classifyCount()).toBeGreaterThan(0);
});

// ───────────────── tick() idle re-engagement (the silent-hang fix) ─────────────────
// onGit/considerCi fires only on a red-CI STATE CHANGE; the PR poller emits no `session:git`
// for an UNCHANGED red head, so an idle full-auto agent sitting on the same red PR is reached
// by NOBODY there. The recurring tick() owns that case — it reads the cached PR (prGit) directly,
// re-engages each idle poll, and ultimately caps + hands back.

// ── #2863: an operator CI restart holds the CI-fix steer ──────────────────────────────────────

test("onGit: the cancelled run's red during a CI restart → no steer; the re-run's failure steers", async () => {
  const restart = { held: true };
  const h = harness({
    session: sess({ status: "running" }),
    repoEnabled: true,
    ciRestartHeld: () => restart.held,
  });
  h.svc.onGit("s1", git({ headSha: "sha1" }));
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  // The hold lifted on the re-run's in-flight sample; it then fails on the same head, inside the
  // original hold window: ciNudged stayed unset, so that edge steers.
  restart.held = false;
  h.svc.onGit("s1", git({ headSha: "sha1" }));
  await flush();
  expect(h.events.filter((e) => e.steer === CI_FIX_STEER)).toHaveLength(1);
});

test("tick: red head during a CI restart → claims without steer or classify; steers after it lifts", async () => {
  const restart = { held: true };
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    prGit: git(),
    verdict: { kind: "finished", summary: "done" },
    ciRestartHeld: () => restart.held,
  });
  await h.svc.tick();
  await h.svc.onDone("s1");
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.classifyCount()).toBe(0);
  restart.held = false; // the re-run failed while still held: the first tick after release steers
  await h.svc.tick();
  await flush();
  expect(h.events.filter((e) => e.steer === CI_FIX_STEER)).toHaveLength(1);
});

// ── #3426: the critic reviewing a red head holds its CI-fix steer ─────────────────────────────

test("onGit: red CI on the head the critic reviews → no CI-fix steer; steers once the hold lifts", async () => {
  const critic = { head: "sha1" as string | null };
  const h = harness({
    session: sess({ status: "running" }),
    repoEnabled: true,
    criticReviewing: (_id, sha) => critic.head === sha,
  });
  h.svc.onGit("s1", git({ headSha: "sha1" }));
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(0);
  // ciNudged stayed unset: a later edge on the same head steers once nothing holds it.
  critic.head = null;
  h.svc.onGit("s1", git({ headSha: "sha1" }));
  await flush();
  expect(h.events.filter((e) => e.steer === CI_FIX_STEER)).toHaveLength(1);
});

test("onGit: a critic on ANOTHER head does not hold this head's CI-fix steer", async () => {
  const h = harness({
    session: sess({ status: "running" }),
    repoEnabled: true,
    criticReviewing: (_id, sha) => sha === "older",
  });
  h.svc.onGit("s1", git({ headSha: "sha1" }));
  await flush();
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
});

test("tick: held red head → claims without steer, bump or pause; steers after the hold lifts", async () => {
  const critic = { head: "sha1" as string | null };
  const h = harness({
    session: sess({ status: "done", autopilotStepCount: 10 }), // at the cap: still no pause while held
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    criticReviewing: (_id, sha) => critic.head === sha,
  });
  await h.svc.tick();
  await flush();
  expect(h.events.some((e) => "steer" in e || "pause" in e)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(10);
  expect(h.state().autopilotPaused).toBe(false);
  critic.head = null;
  await h.svc.tick();
  await flush();
  expect(h.state().autopilotPaused).toBe(true); // cap reached → normal hand-back once released
});

test("tick: held red head on a non-full-auto session → no steer; steers after the hold lifts", async () => {
  const critic = { head: "sha1" as string | null };
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    prGit: git(),
    criticReviewing: (_id, sha) => critic.head === sha,
  });
  await h.svc.tick();
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  critic.head = null;
  await h.svc.tick();
  await flush();
  expect(h.events.filter((e) => e.steer === CI_FIX_STEER)).toHaveLength(1);
  expect(h.state().autopilotStepCount).toBe(1);
});

test("onDone: held red head is claimed (no classify, no steer)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    openPr: true,
    prGit: git(),
    criticReviewing: () => true,
  });
  await h.svc.onDone("s1");
  await flush();
  expect(h.classifyCount()).toBe(0);
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("held red head records no capacity demand", async () => {
  let asked = 0;
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    criticReviewing: () => true,
    capacity: async () => {
      asked++;
      return true;
    },
  });
  await h.svc.tick();
  h.svc.onGit("s1", git());
  await flush();
  expect(asked).toBe(0);
});

test("noteCiSteered: counts one CI-fix attempt and the onGit edge doesn't repeat it", async () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true });
  h.svc.noteCiSteered("s1", "sha1");
  expect(h.state().autopilotStepCount).toBe(1);
  h.svc.onGit("s1", git({ headSha: "sha1" }));
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(1);
});

test("noteCiSteered: no-op when autopilot is off or the session is handed back", () => {
  const off = harness({ session: sess({ autopilotEnabled: null }), repoEnabled: false });
  off.svc.noteCiSteered("s1", "sha1");
  expect(off.state().autopilotStepCount).toBe(0);
  const paused = harness({ session: sess({ autopilotPaused: true }), repoEnabled: true });
  paused.svc.noteCiSteered("s1", "sha1");
  expect(paused.state().autopilotStepCount).toBe(0);
});

test("CI_FIX_STEER no longer claims the critic skips a red PR", () => {
  expect(CI_FIX_STEER).not.toContain("won't review");
});

// ── Red head with checks still running: one early CI-fix steer, then hold until CI settles ──

/** Red rollup while another job still runs: GitHub can't re-run anything yet. */
const redRunning = (headSha = "sha1"): GitState =>
  git({
    headSha,
    runningChecks: ["CI / scale"],
    jobs: [
      { name: "CI / test", state: "failure" },
      { name: "CI / scale", state: "pending" },
    ],
  });
const redSettled = (headSha = "sha1"): GitState =>
  git({ headSha, runningChecks: [], jobs: [{ name: "CI / test", state: "failure" }] });
const RUNNING_STEER = `${CI_FIX_STEER}\n${CI_RUNNING_NOTE}`;
const ciFixSteers = (h: { events: any[] }) =>
  h.events.filter((e) => typeof e.steer === "string" && e.steer.startsWith(CI_FIX_STEER));

async function captureLog(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines;
}

test("ci-running: idle ticks send one early steer, then hold — no bump, no pause, no classify", async () => {
  const h = harness({
    session: sess({ status: "done", autopilotStepCount: 8 }),
    repoEnabled: true,
    openPr: true,
    prGit: redRunning(),
  });
  const lines = await captureLog(async () => {
    for (let i = 0; i < 5; i++) {
      await h.svc.tick();
      await flush();
    }
    await h.svc.onDone("s1");
    await flush();
  });
  expect(ciFixSteers(h)).toEqual([{ steer: RUNNING_STEER }]);
  expect(h.state().autopilotStepCount).toBe(9);
  expect(h.state().autopilotPaused).toBe(false);
  expect(h.classifyCount()).toBe(0);
  expect(lines.filter((l) => l.includes("reason=ci-running"))).toHaveLength(1);
});

test("ci-running: the onGit edge steer counts as the early steer; ticks then hold", async () => {
  const h = harness({ session: sess({ status: "done" }), repoEnabled: true, prGit: redRunning() });
  h.svc.onGit("s1", redRunning());
  await flush();
  for (let i = 0; i < 3; i++) {
    await h.svc.tick();
    await flush();
  }
  expect(ciFixSteers(h)).toEqual([{ steer: RUNNING_STEER }]);
});

test("ci-running: once every job finishes red, the next tick steers again", async () => {
  const o: { session: Session; repoEnabled: boolean; prGit: GitState } = {
    session: sess({ status: "done" }),
    repoEnabled: true,
    prGit: redRunning(),
  };
  const h = harness(o);
  await h.svc.tick();
  await h.svc.tick();
  await flush();
  expect(ciFixSteers(h)).toHaveLength(1);
  o.prGit = redSettled();
  await h.svc.tick();
  await flush();
  expect(ciFixSteers(h)).toEqual([{ steer: RUNNING_STEER }, { steer: CI_FIX_STEER }]);
});

test("ci-running: a new head gets its own early steer", async () => {
  const o: { session: Session; repoEnabled: boolean; prGit: GitState } = {
    session: sess({ status: "done" }),
    repoEnabled: true,
    prGit: redRunning("sha1"),
  };
  const h = harness(o);
  await h.svc.tick();
  await flush();
  o.prGit = redRunning("sha2");
  await h.svc.tick();
  await h.svc.tick();
  await flush();
  expect(ciFixSteers(h)).toHaveLength(2);
});

test("ci-running: without job data a red head re-steers as before", async () => {
  const h = harness({ session: sess({ status: "done" }), repoEnabled: true, prGit: git() });
  for (let i = 0; i < 3; i++) await h.svc.tick();
  await flush();
  expect(ciFixSteers(h)).toEqual(Array(3).fill({ steer: CI_FIX_STEER }));
});

test("ci-running: a steered running red head that falls behind still gets its rebase steer", async () => {
  const o: {
    session: Session;
    repoEnabled: boolean;
    openPr: boolean;
    prGit: GitState;
    review: ReviewVerdict;
  } = {
    session: sess({ status: "done" }),
    repoEnabled: true,
    openPr: true,
    prGit: redRunning(),
    review: review(),
  };
  const h = harness(o);
  await h.svc.tick();
  await flush();
  expect(ciFixSteers(h)).toHaveLength(1);
  o.prGit = { ...redRunning(), mergeStateStatus: "behind" };
  await h.svc.tick();
  await flush();
  expect(h.events).toContainEqual({ steer: rebaseSteer("main") });
  expect(ciFixSteers(h)).toHaveLength(1);
});

test("ci-running: a held head records no capacity demand", async () => {
  let asked = 0;
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    prGit: redRunning(),
    capacity: async () => {
      asked++;
      return true;
    },
  });
  await h.svc.tick();
  await flush();
  const after = asked;
  await h.svc.tick();
  h.svc.onGit("s1", redRunning());
  await flush();
  expect(asked).toBe(after);
});

/** A stuck-red full-auto idle session: autopilot on, full-auto, cached open+red PR. */
function stuckRed(over: Partial<Session> = {}) {
  return harness({
    session: sess({ status: "done", ...over }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(), // open + failure
  });
}

test("real-trigger regression: repeated tick() re-engages an idle red PR, then caps + notifies", async () => {
  const h = stuckRed();
  // Each tick re-engages (step++ + CI-fix steer) — NO onGit needed (the gitStateChanged gate
  // never re-emits for the unchanged red head). Drive ticks until the step budget (cap 10) trips.
  for (let i = 0; i < 10; i++) h.svc.tick();
  await flush(); // the fire-and-forget steers land after the async paneAlive check
  expect(h.events.filter((e) => "steer" in e && e.steer === CI_FIX_STEER).length).toBe(10);
  expect(h.state().autopilotStepCount).toBe(10);
  expect(h.state().autopilotPaused).toBe(false);
  // The 11th tick is at the cap → pause + push (onPause), no further steer.
  h.svc.tick();
  await flush();
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.events).toContainEqual({ pause: "s1", q: CI_CAP_MESSAGE });
  expect(h.events.filter((e) => "steer" in e).length).toBe(10); // no steer on the cap tick
});

test("idle gate: tick() does not steer a running session", () => {
  const h = stuckRed({ status: "running" });
  h.svc.tick();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(0);
});

test("idle gate: tick() does not steer a background-busy resting session", () => {
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    backgroundBusy: () => true,
  });
  h.svc.tick();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(0);
});

test("idle gate: tick() does not steer a blocked session", () => {
  const h = stuckRed({ status: "blocked" });
  h.svc.tick();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(0);
});

test("onDone guard: stuck-red full-auto re-engages and does NOT classify", async () => {
  const h = stuckRed();
  await h.svc.onDone("s1");
  await flush();
  expect(h.classifyCount()).toBe(0); // never reached the LLM classifier
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
  expect(h.state().autopilotStepCount).toBe(1);
});

test("pending guard: tick() does not re-engage while a classify is mid-flight", async () => {
  // A `done`/idle session is exactly the status held while onDone→consider→classify() awaits the
  // LLM. Without the `pending` guard a tick would steer CI_FIX_STEER + bump over that in-flight
  // classify, racing its dispatch. The guard makes reEngageCi bail so the classify's own dispatch acts.
  const h = stuckRed();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  (h.svc as any).deps.classify = async (): Promise<AutopilotVerdict> => {
    await gate;
    return { kind: "complete", summary: "done" };
  };
  const inflight = h.svc.onBlock("s1", block()); // consider() adds `pending`, then awaits classify
  await Promise.resolve(); // yield so onBlock reaches the classify await with `pending` set
  h.svc.tick(); // `pending` set → reEngageCi bails → no CI steer, no bump
  expect(h.events.some((e) => "steer" in e && e.steer === CI_FIX_STEER)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(0);
  release();
  await inflight; // let the gated classify settle so no promise dangles
});

test("guaranteed hand-back on a dead pane: failed resume still bumps toward the cap", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    paneAlive: false,
    resumeOk: false, // resume fails → steer never lands
  });
  // The bump happens BEFORE the (failing) steer, so each tick counts toward the cap regardless.
  for (let i = 0; i < 10; i++) h.svc.tick();
  await flush(); // flush the fire-and-forget sendSteer microtasks
  expect(h.state().autopilotStepCount).toBe(10);
  expect(h.events.some((e) => "steer" in e)).toBe(false); // resume failed → nothing steered
  h.svc.tick(); // at cap → pause
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.events).toContainEqual({ pause: "s1", q: CI_CAP_MESSAGE });
});

test("negative: tick() ignores a session with no PR (prGit null)", () => {
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    prGit: null,
  });
  h.svc.tick();
  expect(h.events.length).toBe(0);
});

test("negative: tick() ignores a green PR", () => {
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git({ checks: "success" }),
  });
  h.svc.tick();
  expect(h.events.length).toBe(0);
});

test("negative: tick() ignores a pending PR", () => {
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git({ checks: "pending" }),
  });
  h.svc.tick();
  expect(h.events.length).toBe(0);
});

test("negative: tick() ignores a closed PR even when red", () => {
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git({ state: "closed" }),
  });
  h.svc.tick();
  expect(h.events.length).toBe(0);
});

test("negative: tick() ignores a guard-paused session", () => {
  const h = stuckRed({ autopilotPaused: true, autopilotQuestion: CI_CAP_MESSAGE });
  h.svc.tick();
  expect(h.events.length).toBe(0);
});

test("negative: tick() ignores a complete landing-repair session", () => {
  const h = stuckRed({ autopilotComplete: true, landingRepair: true });
  h.svc.tick();
  expect(h.events.length).toBe(0);
});

test("negative: tick() ignores an autopilot-disabled session", () => {
  const h = harness({
    session: sess({ status: "done", autopilotEnabled: false }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
  });
  h.svc.tick();
  expect(h.events.length).toBe(0);
});

/** An idle non-full-auto autopilot session on an open+red PR (autopilot on, merge train off). */
function stuckRedAttendedMerge(over: Partial<Session> = {}) {
  return harness({
    session: sess({ status: "done", ...over }),
    repoEnabled: true,
    fullAuto: false,
    prGit: git(),
  });
}

test("non-full-auto: tick() re-engages an idle red PR (step++ + CI-fix steer)", async () => {
  const h = stuckRedAttendedMerge();
  await h.svc.tick();
  await flush();
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
  expect(h.state().autopilotStepCount).toBe(1);
});

test("non-full-auto: tick() hands back at the step cap with CI_CAP_MESSAGE", async () => {
  const h = stuckRedAttendedMerge({ autopilotStepCount: 10 });
  await h.svc.tick();
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.events).toContainEqual({ pause: "s1", q: CI_CAP_MESSAGE });
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("non-full-auto: tick() does not steer a working or background-busy red session", async () => {
  const running = stuckRedAttendedMerge({ status: "running" });
  await running.svc.tick();
  expect(running.events.some((e) => "steer" in e)).toBe(false);
  const busy = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: false,
    prGit: git(),
    backgroundBusy: () => true,
  });
  await busy.svc.tick();
  expect(busy.events.some((e) => "steer" in e)).toBe(false);
});

/** Capture `ci-red skip` log lines emitted while `fn` runs. */
async function ciSkipLogs(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const spy = mock((...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (line.includes("ci-red skip")) lines.push(line);
  });
  const orig = console.log;
  console.log = spy;
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines;
}

test("ci-red skip: a guard-paused red session logs its reason once per head", async () => {
  let pr = git({ headSha: "aaaaaaa1" });
  const h = harness({
    session: sess({ status: "done", autopilotPaused: true, autopilotQuestion: CI_CAP_MESSAGE }),
    repoEnabled: true,
    get prGit() {
      return pr;
    },
  });
  const lines = await ciSkipLogs(async () => {
    h.svc.onGit("s1", pr);
    await h.svc.tick();
    await h.svc.tick();
    pr = git({ headSha: "bbbbbbb2" });
    await h.svc.tick();
  });
  expect(lines).toEqual([
    "[autopilot] ci-red skip TASK-01 head=aaaaaaa reason=paused",
    "[autopilot] ci-red skip TASK-01 head=bbbbbbb reason=paused",
  ]);
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("ci-red skip: a background-busy red session logs background-busy", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    prGit: git(),
    backgroundBusy: () => true,
  });
  const lines = await ciSkipLogs(async () => {
    await h.svc.tick();
    await h.svc.tick();
  });
  expect(lines).toEqual(["[autopilot] ci-red skip TASK-01 head=sha1 reason=background-busy"]);
});

test("ci-red skip: a green PR logs nothing", async () => {
  const h = harness({
    session: sess({ status: "done", autopilotPaused: true }),
    repoEnabled: true,
    prGit: git({ checks: "success" }),
  });
  const lines = await ciSkipLogs(() => h.svc.tick());
  expect(lines).toEqual([]);
});

test("non-full-auto: onDone on a red PR re-engages without classifying", async () => {
  const h = stuckRedAttendedMerge();
  h.svc.onGit("s1", git()); // edge steer for this head
  await flush();
  await h.svc.onDone("s1"); // idle again on the same red head
  await flush();
  expect(h.classifyCount()).toBe(0);
  expect(h.events.filter((e) => e.steer === CI_FIX_STEER)).toHaveLength(2);
  expect(h.state().autopilotStepCount).toBe(2);
});

test("negative: tick() ignores an archived session", () => {
  const h = stuckRed({ status: "archived" });
  h.svc.tick();
  expect(h.events.length).toBe(0);
});

// ───────────────────────── research guard ─────────────────────────
// A research session (research: true) in an autopilot-enabled repo is reached by dispatch()
// via the normal onBlock/onDone paths. The guard bars both PR-language steer paths while
// leaving the complete path and non-research behavior untouched.

test("research + finished verdict (no PR) → markComplete, no open-PR steer", async () => {
  const h = harness({
    session: sess({ research: true, status: "done" }),
    verdict: { kind: "finished", summary: "Research done." },
  });
  await h.svc.onDone("s1");
  // No steer event at all — not even a non-PR steer
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  // markComplete fired
  expect(h.events).toContainEqual({ complete: "s1", summary: "Research done." });
  expect(h.state().autopilotComplete).toBe(true);
  expect(h.state().autopilotPaused).toBe(false);
});

test("research + gate verdict → RESEARCH_PROCEED_STEER sent, not PROCEED_STEER", async () => {
  const h = harness({
    session: sess({ research: true }),
    verdict: { kind: "gate", summary: "asking to proceed" },
  });
  await h.svc.onBlock("s1", block());
  const steerEv = h.events.find((e) => "steer" in e);
  expect(steerEv).toBeDefined();
  expect(steerEv.steer).toBe(RESEARCH_PROCEED_STEER);
  expect(steerEv.steer).not.toContain("pull request");
  expect(steerEv.steer).not.toBe(PROCEED_STEER);
  expect(h.state().autopilotStepCount).toBe(1);
});

test("research + complete verdict → markComplete (clean-done preserved)", async () => {
  const h = harness({
    session: sess({ research: true, status: "done" }),
    verdict: { kind: "complete", summary: "Research report filed." },
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.events).toContainEqual({ complete: "s1", summary: "Research report filed." });
  expect(h.state().autopilotComplete).toBe(true);
});

test("research + finished + PR already open → early-return (no steer, no markComplete)", async () => {
  const h = harness({
    session: sess({ research: true, status: "done" }),
    verdict: { kind: "finished", summary: "done" },
    openPr: true,
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.events.some((e) => "complete" in e)).toBe(false);
  expect(h.state().autopilotComplete).toBe(false);
});

// Negative controls: guard must not bleed into normal sessions
test("non-research + finished verdict → still gets open-PR steer", async () => {
  const h = harness({
    session: sess({ research: false }),
    verdict: { kind: "finished", summary: "done" },
  });
  await h.svc.onBlock("s1", block(["I'm done."]));
  expect(h.events).toContainEqual({ steer: OPEN_PR_STEER_MAIN });
  expect(h.events.some((e) => "complete" in e)).toBe(false);
});

test("non-research + gate verdict → still gets PROCEED_STEER, not RESEARCH_PROCEED_STEER", async () => {
  const h = harness({
    session: sess({ research: false }),
    verdict: { kind: "gate", summary: "asking to proceed" },
  });
  await h.svc.onBlock("s1", block());
  const steerEv = h.events.find((e) => "steer" in e);
  expect(steerEv).toBeDefined();
  expect(steerEv.steer).toBe(PROCEED_STEER);
  expect(steerEv.steer).not.toBe(RESEARCH_PROCEED_STEER);
});

// ───────────────────────── landingRepair guard ─────────────────────────
// A landingRepair session pushes directly to the epic integration branch and never opens a
// PR. The check runs BEFORE the hasPr early-return (unlike research/normal paths) so a repair
// session that erroneously opened a PR is still marked complete — never left hanging by the
// hasPr short-circuit.

test("landingRepair + finished verdict (no PR) → markComplete, no open-PR steer", async () => {
  const h = harness({
    session: sess({ landingRepair: true, status: "done" }),
    verdict: { kind: "finished", summary: "Repair pushed." },
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.events).toContainEqual({ complete: "s1", summary: "Repair pushed." });
  expect(h.state().autopilotComplete).toBe(true);
  expect(h.state().autopilotPaused).toBe(false);
});

test("landingRepair + finished + PR already open → still markComplete (ordering regression guard)", async () => {
  // The load-bearing ordering: the landingRepair branch runs BEFORE hasPr's early-return in
  // dispatch(), so even if a PR slipped out, the repair session is still marked complete, not
  // left hanging. fullAuto:true is needed to get PAST the separate eligible() hasPr gate (which
  // stands non-full-auto sessions down before dispatch runs at all) so this test actually
  // exercises dispatch()'s internal ordering, not eligible()'s.
  const h = harness({
    session: sess({ landingRepair: true, status: "done" }),
    verdict: { kind: "finished", summary: "done" },
    openPr: true,
    fullAuto: true,
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.events).toContainEqual({ complete: "s1", summary: "done" });
  expect(h.state().autopilotComplete).toBe(true);
});

test("landingRepair + finished verdict with empty summary → COMPLETE_MESSAGE fallback", async () => {
  const h = harness({
    session: sess({ landingRepair: true, status: "done" }),
    verdict: { kind: "finished", summary: "" },
  });
  await h.svc.onDone("s1");
  const ev = h.events.find((e) => "complete" in e);
  expect(ev.summary).toContain("task complete");
});

test("landingRepair + complete verdict, no diff, no PR → markComplete, no empty-completion steer", async () => {
  // The repair pushes HEAD to the integration branch (its base), so diff-vs-base is empty by
  // design — the empty-completion gate must not steer it to open a PR.
  const h = harness({
    session: sess({ landingRepair: true, auto: true, status: "done" }),
    verdict: { kind: "complete", summary: "Conflicts resolved and pushed." },
    repoEnabled: true,
    openPr: false,
    hasDiff: false,
  });
  let hasDiffCalled = false;
  (h.svc as any).deps.hasDiff = async () => {
    hasDiffCalled = true;
    return false;
  };
  await h.svc.onDone("s1");
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.events).toContainEqual({ complete: "s1", summary: "Conflicts resolved and pushed." });
  expect(h.state().autopilotComplete).toBe(true);
  expect(h.state().autopilotPaused).toBe(false);
  expect(h.state().completionRepromptCount).toBe(0);
  expect(hasDiffCalled).toBe(false);
});

// Negative control: guard must not bleed into normal (non-repair) sessions
test("non-landingRepair + finished + PR already open → early-return (no steer, no markComplete)", async () => {
  const h = harness({
    session: sess({ landingRepair: false, status: "done" }),
    verdict: { kind: "finished", summary: "done" },
    openPr: true,
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.events.some((e) => "complete" in e)).toBe(false);
  expect(h.state().autopilotComplete).toBe(false);
});

// ───────────── merge-train stand-down (don't double-steer the train's rebase) ─────────────
// While a session is merge-train-marked (mergingSince !== null) the train owns it and steers its
// own rebase. Autopilot's CI-fix loop (considerCi + reEngageCi) must stand down so two controllers
// don't steer one agent at once. The gate/classify path stays alive (a procedural prompt must not
// stall the rebase). The mark is the canonical "in a train" signal (pr-poller.ts:223), kept fresh
// by the 60s sweepStaleMerging.

test("merge-train: onGit/considerCi suppressed while marked (no CI steer, no bump)", async () => {
  const h = harness({
    session: sess({ status: "running", mergingSince: Date.now(), mergingTrainId: "train-1" }),
    repoEnabled: true,
  });
  h.svc.onGit("s1", git()); // open + red
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(0);
});

test("merge-train: tick/reEngageCi suppressed while marked (no steer)", () => {
  const h = stuckRed({ mergingSince: Date.now(), mergingTrainId: "train-1" });
  h.svc.tick();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(0);
});

test("merge-train: onDone short-circuits BEFORE classify (no steer, no terminal state)", async () => {
  // The critical regression guard: a marked, idle, open+red FULL-AUTO session whose onDone fires
  // must claim ownership (reEngageCi returns true) so onDone returns BEFORE consider()/classify().
  // If reEngageCi returned false, the LLM classifier could mark this session complete/paused — a
  // terminal state that would survive the mark clearing and wedge the CI-fix loop shut forever.
  const h = stuckRed({ mergingSince: Date.now(), mergingTrainId: "train-1" });
  await h.svc.onDone("s1");
  expect(h.classifyCount()).toBe(0); // (c) classify never invoked → reEngageCi returned true
  expect(h.events.some((e) => "steer" in e)).toBe(false); // (a) no CI-fix steer
  expect(h.state().autopilotComplete).toBe(false); // (b) not wedged terminal
  expect(h.state().autopilotPaused).toBe(false);
  expect(h.state().autopilotStepCount).toBe(0); // no bump
});

test("merge-train: CI-fix resumes once the mark clears (guard is the only suppressor)", async () => {
  // Same session as the suppressed case but with mergingSince null → the CI-fix steer fires again,
  // proving the mark was the only thing holding the loop down and nothing wedged it terminal.
  const h = harness({
    session: sess({ status: "running", mergingSince: null }),
    repoEnabled: true,
  });
  h.svc.onGit("s1", git());
  await flush();
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
  expect(h.state().autopilotStepCount).toBe(1);
});

test("merge-train: gate/classify path is NOT suppressed by the mark (CI-fix-only scope)", async () => {
  // A marked session that hits a procedural gate still gets its PROCEED_STEER — the stand-down is
  // scoped to the CI-fix loop, not the gate-unblock path the train's rebase depends on.
  const h = harness({
    session: sess({ mergingSince: Date.now(), mergingTrainId: "train-1" }),
    repoEnabled: true,
    verdict: { kind: "gate", summary: "asking to start" },
  });
  await h.svc.onBlock("s1", block());
  expect(h.events).toContainEqual({ steer: PROCEED_STEER });
  expect(h.state().autopilotStepCount).toBe(1);
});

// ───────────────────── completion-verification gate (#1009) ─────────────────────
// For drain (auto:true) sessions, a `complete` verdict is only accepted when something
// actually happened — a committed diff vs base OR an associated PR. On empty: re-prompt
// the agent once, then route to needs-human. Attended sessions are exempt.

test("completion gate: diff exists → markComplete (no gate trip)", async () => {
  // auto:true + hasDiff:true + no PR → gate passes, markComplete fires
  const h = harness({
    session: sess({ auto: true, status: "done" }),
    verdict: { kind: "complete", summary: "All done." },
    repoEnabled: true,
    openPr: false,
    hasDiff: true,
  });
  await h.svc.onDone("s1");
  expect(h.events).toContainEqual({ complete: "s1", summary: "All done." });
  expect(h.state().autopilotComplete).toBe(true);
  expect(h.state().autopilotPaused).toBe(false);
  expect(h.state().completionRepromptCount).toBe(0);
});

test("completion gate: PR exists → markComplete (hasPr short-circuits before hasDiff)", async () => {
  // auto:true + openPr:true + hasDiff:false + fullAuto:true (keeps eligible past PR) →
  // hasPr short-circuit inside dispatch, markComplete fires, hasDiff never called
  const h = harness({
    session: sess({ auto: true, status: "done" }),
    verdict: { kind: "complete", summary: "PR already open." },
    repoEnabled: true,
    openPr: true,
    hasDiff: false,
    fullAuto: true,
  });
  let hasDiffCalled = false;
  (h.svc as any).deps.hasDiff = async () => {
    hasDiffCalled = true;
    return false;
  };
  await h.svc.onDone("s1");
  expect(h.events).toContainEqual({ complete: "s1", summary: "PR already open." });
  expect(h.state().autopilotComplete).toBe(true);
  expect(h.state().autopilotPaused).toBe(false);
  expect(h.state().completionRepromptCount).toBe(0);
  expect(hasDiffCalled).toBe(false); // hasPr short-circuits before hasDiff is called
});

test("completion gate: empty first time → steer EMPTY_COMPLETION_STEER, reprompt count 1", async () => {
  // auto:true + openPr:false + hasDiff:false + count:0 → re-prompt, NOT complete, NOT paused
  const h = harness({
    session: sess({ auto: true, status: "done", completionRepromptCount: 0 }),
    verdict: { kind: "complete", summary: "Nothing to do." },
    repoEnabled: true,
    openPr: false,
    hasDiff: false,
  });
  await h.svc.onDone("s1");
  expect(h.events).toContainEqual({ steer: EMPTY_COMPLETION_STEER });
  expect(h.state().completionRepromptCount).toBe(1);
  expect(h.state().autopilotComplete).toBe(false);
  expect(h.state().autopilotPaused).toBe(false);
});

test("completion gate: empty second time → pause with EMPTY_COMPLETION_MESSAGE, no steer", async () => {
  // auto:true + openPr:false + hasDiff:false + count:1 → pause, no steer
  const h = harness({
    session: sess({ auto: true, status: "done", completionRepromptCount: 1 }),
    verdict: { kind: "complete", summary: "Nothing to do." },
    repoEnabled: true,
    openPr: false,
    hasDiff: false,
  });
  await h.svc.onDone("s1");
  expect(h.events).toContainEqual({ pause: "s1", q: EMPTY_COMPLETION_MESSAGE });
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotComplete).toBe(false);
});

test("completion gate: attended session exempt (auto:false, hasDiff:false → still markComplete)", async () => {
  // Non-drain (auto:false): gate is skipped regardless of diff/PR state
  const h = harness({
    session: sess({ auto: false, status: "done" }),
    verdict: { kind: "complete", summary: "Created issue #99." },
    repoEnabled: true,
    openPr: false,
    hasDiff: false,
  });
  await h.svc.onDone("s1");
  expect(h.events).toContainEqual({ complete: "s1", summary: "Created issue #99." });
  expect(h.state().autopilotComplete).toBe(true);
  expect(h.state().completionRepromptCount).toBe(0);
});

test("completion gate: counter resets on onStatus running", () => {
  // Operator re-engages a paused session → completionRepromptCount reset to 0
  const h = harness({
    session: sess({ autopilotPaused: true, completionRepromptCount: 1 }),
  });
  h.svc.onStatus("s1", "running");
  expect(h.state().completionRepromptCount).toBe(0);
});

test("completion gate: counter resets on onPrOpen", () => {
  // Critic handoff → completionRepromptCount reset to 0
  const h = harness({
    session: sess({ completionRepromptCount: 1 }),
  });
  h.svc.onPrOpen("s1");
  expect(h.state().completionRepromptCount).toBe(0);
});

// ───────────── rebase re-engagement (non-full-auto, review-passed, behind) ─────────────
// Gap closed: a non-full-auto autopilot session stands down at PR-open and the merge train
// never carries it, so when its PR falls behind base (or conflicts) after a passing review
// nobody steers a rebase. reEngageRebase steers one — deliberately stricter than the train's
// needsRebase on the review check (requires a clean head-matched critic sign-off), draft PRs
// excluded, bounded by rebaseCap (no per-head dedup, so the cap actually fires on a stuck head).
const REBASE_STEER_MAIN = rebaseSteer("main");

function review(over: Partial<ReviewVerdict> = {}): ReviewVerdict {
  return {
    sessionId: "s1",
    headSha: "sha1",
    patchId: "p1",
    decision: "commented",
    summary: "",
    body: "",
    findings: [],
    addressRound: 0,
    addressCap: 3,
    streakReviews: 0,
    reviewedPatchIds: [],
    errorRound: 0,
    finalRoundPending: false,
    finalRoundTimeoutMs: 0,
    seenNoteIds: [],
    updatedAt: 0,
    ...over,
  };
}

/** An open + green PR snapshot for the rebase tests (overrides the failure-default git()). */
function greenPr(over: Partial<GitState> = {}): GitState {
  return git({ checks: "success", headSha: "sha1", ...over });
}

const rebased = (h: { mergeStateCalls: any[] }, n: number) =>
  h.mergeStateCalls.some((c) => c.patch.rebaseCount === n);

test("rebase: behind + clean signoff + green → steers rebase + bumps rebaseCount", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    fullAuto: false,
    prGit: greenPr({ mergeStateStatus: "behind" }),
    review: review(),
  });
  await h.svc.onDone("s1");
  await flush();
  expect(h.events).toContainEqual({ steer: REBASE_STEER_MAIN });
  expect(rebased(h, 1)).toBe(true);
});

test("rebase: conflict (mergeable=false) → steers", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    prGit: greenPr({ mergeable: false }),
    review: review(),
  });
  await h.svc.onDone("s1");
  await flush();
  expect(h.events).toContainEqual({ steer: REBASE_STEER_MAIN });
});

test("rebase: #4147 Code Review stand-in — no critic verdict needed; current-head findings hold", async () => {
  const run = async (o: { skip: boolean; review: ReviewVerdict | null }) => {
    const h = harness({
      session: sess({ status: "done" }),
      openPr: true,
      prGit: greenPr({
        mergeable: false,
        claudeShip: { stewardWatching: false, codeReview: "pending" },
      }),
      claudeReviewSkipsCritic: o.skip,
      review: o.review,
    });
    await h.svc.onDone("s1");
    await flush();
    return h.events.some((e) => e.steer === REBASE_STEER_MAIN);
  };
  // opted in: the Code Review check stands in, so no critic sign-off is needed
  expect(await run({ skip: true, review: null })).toBe(true);
  expect(await run({ skip: true, review: review({ headSha: "old", findings: ["x"] }) })).toBe(true);
  // a current-head verdict with findings still holds ("fix first, then rebase")
  expect(await run({ skip: true, review: review({ findings: ["x"] }) })).toBe(false);
  // opted out: today's critic sign-off gate (no verdict → no steer)
  expect(await run({ skip: false, review: null })).toBe(false);
});

test("rebase: draft PR behind → no-op (a rebase can't make a draft mergeable; DRAFT masks BEHIND)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    prGit: greenPr({ isDraft: true, mergeStateStatus: "behind" }),
    review: review(),
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => e.steer === REBASE_STEER_MAIN)).toBe(false);
});

test("rebase: commented-with-findings verdict → no-op (avoids racing the auto-address loop)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    prGit: greenPr({ mergeStateStatus: "behind" }),
    review: review({ findings: ["fix the thing"] }),
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => e.steer === REBASE_STEER_MAIN)).toBe(false);
});

test("rebase: critic on + no verdict + behind → steers (don't wait for the critic on a stale base)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    prGit: greenPr({ mergeStateStatus: "behind" }),
    review: null,
  });
  await h.svc.onDone("s1");
  await flush();
  expect(h.events).toContainEqual({ steer: REBASE_STEER_MAIN });
});

test("rebase: critic on + stale reviewHeadSha + behind → steers (the critic is held while behind)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    prGit: greenPr({ headSha: "sha2", mergeStateStatus: "behind" }),
    review: review({ headSha: "sha1", findings: ["old"] }), // verdict applies to an old head
  });
  await h.svc.onDone("s1");
  await flush();
  expect(h.events).toContainEqual({ steer: REBASE_STEER_MAIN });
});

test("rebase: behind + CI pending + no verdict → steers", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    prGit: greenPr({ checks: "pending", mergeStateStatus: "behind" }),
    review: null,
  });
  await h.svc.onDone("s1");
  await flush();
  expect(h.events).toContainEqual({ steer: REBASE_STEER_MAIN });
});

test("rebase: the behind steer no longer claims the PR passed review", () => {
  expect(REBASE_STEER_MAIN).not.toContain("passed review");
});

test("rebase: changes_requested verdict → no-op", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    prGit: greenPr({ mergeStateStatus: "behind" }),
    review: review({ decision: "changes_requested", findings: ["blocking"] }),
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => e.steer === REBASE_STEER_MAIN)).toBe(false);
});

test("rebase: critic OFF + green + behind → steers (no review requirement)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    criticEnabled: false,
    prGit: greenPr({ mergeStateStatus: "behind" }),
    review: null,
  });
  await h.svc.onDone("s1");
  await flush();
  expect(h.events).toContainEqual({ steer: REBASE_STEER_MAIN });
});

test("rebase: full-auto session → no-op (the merge train owns it)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    fullAuto: true,
    verdict: { kind: "finished", summary: "" },
    prGit: greenPr({ mergeStateStatus: "behind" }),
    review: review(),
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => e.steer === REBASE_STEER_MAIN)).toBe(false);
});

test("rebase: behind + red CI → rebase steer, NOT a CI-fix steer (red ran on a stale base)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    prGit: greenPr({ checks: "failure", mergeStateStatus: "behind" }),
    review: review(),
  });
  await h.svc.onDone("s1");
  await flush();
  expect(h.events).toContainEqual({ steer: REBASE_STEER_MAIN });
  expect(h.events).not.toContainEqual({ steer: CI_FIX_STEER });
});

test("rebase: at cap → pause(REBASE_CAP_MESSAGE), no steer", async () => {
  const h = harness({
    session: sess({ status: "done", autoMergeRebaseCount: 5 }),
    openPr: true,
    rebaseCap: 5,
    prGit: greenPr({ mergeStateStatus: "behind" }),
    review: review(),
  });
  await h.svc.onDone("s1");
  expect(h.events).toContainEqual({ pause: "s1", q: REBASE_CAP_MESSAGE });
  expect(h.events.some((e) => e.steer === REBASE_STEER_MAIN)).toBe(false);
});

test("rebase: no per-head dedup → re-steers each idle episode (marches to the cap)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    prGit: greenPr({ mergeStateStatus: "behind" }),
    review: review(),
  });
  await h.svc.onDone("s1"); // count 0 → 1, steer
  await flush();
  await h.svc.onDone("s1"); // count 1 → 2, steer again (same head, no dedup)
  await flush();
  expect(h.events.filter((e) => e.steer === REBASE_STEER_MAIN).length).toBe(2);
  expect(rebased(h, 2)).toBe(true);
});

test("rebase: PR mergeable+current again → resets rebaseCount, no steer", async () => {
  const h = harness({
    session: sess({ status: "done", autoMergeRebaseCount: 3 }),
    openPr: true,
    prGit: greenPr({ mergeStateStatus: "clean", mergeable: true }),
    review: review(),
  });
  await h.svc.onDone("s1");
  expect(h.mergeStateCalls).toContainEqual({
    id: "s1",
    patch: { rebaseCount: 0, rebaseHead: null, rebaseSteeredAt: null },
  });
  expect(h.events.some((e) => e.steer === REBASE_STEER_MAIN)).toBe(false);
});

test("rebase: tick re-engages an idle behind PR", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    prGit: greenPr({ mergeStateStatus: "behind" }),
    review: review(),
  });
  await h.svc.tick();
  await flush();
  expect(h.events).toContainEqual({ steer: REBASE_STEER_MAIN });
});

test("rebase: tick skips a running session (don't interrupt active work)", async () => {
  const h = harness({
    session: sess({ status: "running" }),
    openPr: true,
    prGit: greenPr({ mergeStateStatus: "behind" }),
    review: review(),
  });
  await h.svc.tick();
  expect(h.events.some((e) => e.steer === REBASE_STEER_MAIN)).toBe(false);
});

// ── behind + red: the rebase actor owns it, the CI-fix loop stands down (never both) ──────

test("behind+red, non-full-auto candidate: red edge sends no CI-fix, the tick only rebases", async () => {
  const pr = greenPr({ checks: "failure", mergeStateStatus: "behind" });
  const h = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    fullAuto: false,
    prGit: pr,
    review: null,
  });
  h.svc.onGit("s1", pr);
  await flush();
  await h.svc.tick();
  await flush();
  expect(h.events).not.toContainEqual({ steer: CI_FIX_STEER });
  expect(h.events).toContainEqual({ steer: REBASE_STEER_MAIN });
});

test("behind+red, non-full-auto with current-head findings: no rebase, CI-fix stays the backstop", async () => {
  const pr = greenPr({ checks: "failure", mergeStateStatus: "behind" });
  const h = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    fullAuto: false,
    prGit: pr,
    review: review({ findings: ["fix the thing"] }),
  });
  h.svc.onGit("s1", pr);
  await flush();
  await h.svc.tick();
  await flush();
  expect(h.events.some((e) => e.steer === REBASE_STEER_MAIN)).toBe(false);
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
});

test("behind+red, full-auto with a fresh train stamp on the current head: no CI-fix on edge or tick", async () => {
  const pr = greenPr({ checks: "failure", mergeStateStatus: "behind" });
  const h = harness({
    session: sess({ status: "idle", autoMergeRebaseHead: "sha1", autoMergeRebaseSteeredAt: 0 }),
    repoEnabled: true,
    fullAuto: true,
    prGit: pr,
    now: 1_000,
  });
  h.svc.onGit("s1", pr);
  await flush();
  await h.svc.tick();
  await flush();
  expect(h.events).not.toContainEqual({ steer: CI_FIX_STEER });
});

test("behindBase-only (mergeStateStatus clean) + red, full-auto, fresh stamp: no CI-fix steer", async () => {
  // A repo without an up-to-date branch rule never reports BEHIND; the train still sees it via
  // git fetch and steers. Its stamp alone must stand the CI-fix loop down.
  const pr = greenPr({ checks: "failure", mergeStateStatus: "clean" });
  const h = harness({
    session: sess({ status: "idle", autoMergeRebaseHead: "sha1", autoMergeRebaseSteeredAt: 0 }),
    repoEnabled: true,
    fullAuto: true,
    prGit: pr,
    now: 1_000,
  });
  h.svc.onGit("s1", pr);
  await flush();
  await h.svc.tick();
  await flush();
  expect(h.events).not.toContainEqual({ steer: CI_FIX_STEER });
});

test("full-auto, fresh stamp on an OLDER head (agent rebased, new head red): CI-fix is sent", async () => {
  const pr = greenPr({ headSha: "sha2", checks: "failure", mergeStateStatus: "clean" });
  const h = harness({
    session: sess({ status: "idle", autoMergeRebaseHead: "sha1", autoMergeRebaseSteeredAt: 0 }),
    repoEnabled: true,
    fullAuto: true,
    prGit: pr,
    now: 1_000,
  });
  h.svc.onGit("s1", pr);
  await flush();
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
});

test("behind+red, full-auto, no stamp: the red edge defers; the idle tick backstops with CI-fix", async () => {
  const pr = greenPr({ checks: "failure", mergeStateStatus: "behind" });
  const h = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    fullAuto: true,
    prGit: pr,
  });
  h.svc.onGit("s1", pr);
  await flush();
  // Deferred to the train's pump on the same edge — and the head is NOT marked nudged.
  expect(h.events).not.toContainEqual({ steer: CI_FIX_STEER });
  await h.svc.tick(); // still no stamp → the train declined → CI-fix takes it
  await flush();
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
});

test("behind+red, full-auto, STALE stamp on the current head: the tick sends CI-fix", async () => {
  const pr = greenPr({ checks: "failure", mergeStateStatus: "behind" });
  const h = harness({
    session: sess({ status: "idle", autoMergeRebaseHead: "sha1", autoMergeRebaseSteeredAt: 0 }),
    repoEnabled: true,
    fullAuto: true,
    prGit: pr,
    now: OWNERSHIP_TTL_MS + 1,
  });
  await h.svc.tick();
  await flush();
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
});

test("behind+red, full-auto at the rebase cap: reEngageCi hands back with REBASE_CAP_MESSAGE", async () => {
  const pr = greenPr({ checks: "failure", mergeStateStatus: "behind" });
  const h = harness({
    session: sess({ status: "idle", autoMergeRebaseCount: 5 }),
    repoEnabled: true,
    fullAuto: true,
    rebaseCap: 5,
    prGit: pr,
  });
  await h.svc.tick();
  await flush();
  expect(h.events).toContainEqual({ pause: "s1", q: REBASE_CAP_MESSAGE });
  expect(h.events).not.toContainEqual({ steer: CI_FIX_STEER });
});

test("behind with a current-head SPAWN-ABORTED error verdict → steers (no critic ran)", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    prGit: greenPr({ mergeStateStatus: "behind" }),
    review: review({ decision: "error", spawnAborted: true }),
  });
  await h.svc.onDone("s1");
  await flush();
  expect(h.events).toContainEqual({ steer: REBASE_STEER_MAIN });
});

test("behind with a current-head real error verdict → no steer", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    openPr: true,
    prGit: greenPr({ mergeStateStatus: "behind" }),
    review: review({ decision: "error" }),
  });
  await h.svc.onDone("s1");
  expect(h.events.some((e) => e.steer === REBASE_STEER_MAIN)).toBe(false);
});

test("rebasesWhenBehind: full-auto or autopilot-on-and-not-handed-back only", () => {
  const on = harness({ session: sess(), fullAuto: false });
  expect(on.svc.rebasesWhenBehind(sess())).toBe(true);
  expect(on.svc.rebasesWhenBehind(sess({ autopilotPaused: true }))).toBe(false);
  expect(on.svc.rebasesWhenBehind(sess({ autopilotComplete: true }))).toBe(false);
  expect(on.svc.rebasesWhenBehind(sess({ autopilotEnabled: false }))).toBe(false);
  const fa = harness({ session: sess(), fullAuto: true });
  expect(fa.svc.rebasesWhenBehind(sess({ autopilotPaused: true }))).toBe(true);
});

// ── MCP OAuth stand-down (human-only auth prompt) ───────────────────────────────────────
// An awaiting-input block carrying an authUrl is a human-only OAuth flow autopilot cannot
// complete, so it must stand down on every steer path and recover once the operator resumes.
const AUTH_URL_SD = "https://mcp.sentry.dev/oauth/authorize?response_type=code&client_id=x";
const authBlock = (): BlockReason => ({
  shape: "awaiting-input",
  options: [],
  tail: ["Open this URL in your browser"],
  authUrl: AUTH_URL_SD,
});

test("onBlock with an authUrl stands autopilot down — no steer, no classify", async () => {
  const h = harness({ session: sess(), verdict: { kind: "gate", summary: "start?" } });
  await h.svc.onBlock("s1", authBlock());
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.classifyCount()).toBe(0);
});

test("a later non-auth block clears the auth stand-down and steers normally", async () => {
  const h = harness({ session: sess(), verdict: { kind: "gate", summary: "start?" } });
  await h.svc.onBlock("s1", authBlock()); // stand down
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  await h.svc.onBlock("s1", block()); // null authUrl → clears, considers → gate → steer
  expect(h.events).toContainEqual({ steer: PROCEED_STEER });
});

test("onDone stands down on a pending auth URL — before classify, no complete/pause", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    verdict: { kind: "finished", summary: "done" },
    pendingAuthUrl: AUTH_URL_SD,
  });
  await h.svc.onDone("s1");
  expect(h.classifyCount()).toBe(0);
  expect(h.events.some((e) => "steer" in e || "complete" in e || "pause" in e)).toBe(false);
});

test("post-classify re-check blocks a terminal verdict when the auth URL flushes during classify", async () => {
  // The block has no authUrl (onBlock's pre-guard clears any stand-down) so consider() runs
  // classify; the URL is present by the time it resolves (pendingAuthUrl set), so the
  // post-classify re-check must stand down BEFORE dispatch — classify ran but nothing steered.
  const h = harness({
    session: sess(),
    verdict: { kind: "finished", summary: "done" },
    pendingAuthUrl: AUTH_URL_SD,
  });
  await h.svc.onBlock("s1", block());
  expect(h.classifyCount()).toBe(1);
  expect(h.events.some((e) => "steer" in e || "complete" in e)).toBe(false);
});

test("reEngageCi respects the auth stand-down; onStatus(running) clears it", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(), // open + failing CI
    pendingAuthUrl: null, // set authPending via the authUrl block below, not the dep
  });
  void h.svc.onBlock("s1", authBlock()); // sets the stand-down (add is synchronous)
  h.svc.tick();
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false); // reEngageCi stood down
  h.svc.onStatus("s1", "running"); // operator resumed → clears the stand-down
  h.svc.tick();
  await flush();
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
});

// ── Defects A/B/D on the autopilot side ─────────────────────────────────────────

/** An open, conflicting PR snapshot. `checks` defaults to "none" — Defect A's shape, where CI
 *  never ran because GitHub couldn't build the merge ref. */
function dirtyGit(over: Partial<GitState> = {}): GitState {
  return {
    state: "open",
    checks: "none",
    noCi: false,
    headSha: "sha1",
    number: 7,
    deployConfigured: false,
    mergeable: false,
    mergeStateStatus: "dirty",
    ...over,
  } as GitState;
}

test("A: an idle non-full-auto session with a conflicting PR + checks:none IS steered", async () => {
  const h = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    criticEnabled: false,
    prGit: dirtyGit(),
  });
  await h.svc.tick();
  await flush();
  expect(h.events.some((e) => typeof e.steer === "string")).toBe(true);
});

test("A: the conflict steer names the conflict and does NOT claim review passed", async () => {
  const h = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    criticEnabled: false,
    prGit: dirtyGit(),
  });
  await h.svc.tick();
  await flush();
  const steer = h.events.find((e) => typeof e.steer === "string")?.steer as string;
  expect(steer).toContain("merge conflicts");
  expect(steer).not.toContain("passed review");
});

test("B: a conflicting DRAFT is steered (the draft skip is waived on conflict)", async () => {
  const h = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    criticEnabled: false,
    prGit: dirtyGit({ isDraft: true, mergeable: null }),
  });
  await h.svc.tick();
  await flush();
  expect(h.events.some((e) => typeof e.steer === "string")).toBe(true);
});

test("D: reEngageRebase does NOT reset-and-bail on dirty + mergeable:null", async () => {
  // Previously `mergeable !== false` read this as conflict-free: counter cleared, no steer,
  // every tick — silently defeating the conflict path.
  const h = harness({
    session: sess({ status: "idle", autoMergeRebaseCount: 2 }),
    repoEnabled: true,
    criticEnabled: false,
    prGit: dirtyGit({ checks: "success", mergeable: null }),
  });
  await h.svc.tick();
  await flush();
  expect(h.mergeStateCalls).not.toContainEqual({
    id: "s1",
    patch: { rebaseCount: 0, rebaseHead: null, rebaseSteeredAt: null },
  });
  expect(h.events.some((e) => typeof e.steer === "string")).toBe(true);
});

// ── red + dirty: ownership stand-down, never orphaned, never mid-work ────────────

test("8(a): a RECENT steer stamp stands the CI-fix loop down (the train owns it)", async () => {
  const h = harness({
    session: sess({ status: "idle", autoMergeRebaseSteeredAt: 0, autoMergeRebaseCount: 1 }),
    repoEnabled: true,
    fullAuto: true,
    now: 1_000,
  });
  h.svc.onGit("s1", dirtyGit({ checks: "failure" }));
  await flush();
  expect(h.events).not.toContainEqual({ steer: CI_FIX_STEER });
});

test("8(d): a STALE stamp releases ownership — CI-fix resumes despite a non-zero count", async () => {
  // The counter is deliberately non-zero: the STAMP gates this, not the count.
  const h = harness({
    session: sess({ status: "idle", autoMergeRebaseSteeredAt: 0, autoMergeRebaseCount: 3 }),
    repoEnabled: true,
    fullAuto: true,
    now: OWNERSHIP_TTL_MS + 1,
  });
  h.svc.onGit("s1", dirtyGit({ checks: "failure" }));
  await flush();
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
});

test("8(f): eligibility decaying after a counted rebase still leaves the session acted on", async () => {
  // changes_requested makes the train decline; once ownership lapses the CI-fix loop must take
  // the session back rather than leaving it claimed by nobody.
  const h = harness({
    session: sess({ status: "idle", autoMergeRebaseSteeredAt: 0, autoMergeRebaseCount: 3 }),
    repoEnabled: true,
    fullAuto: true,
    criticEnabled: true,
    review: { decision: "changes_requested", findings: ["x"], headSha: "sha1" } as any,
    now: OWNERSHIP_TTL_MS + 1,
  });
  h.svc.onGit("s1", dirtyGit({ checks: "failure" }));
  await flush();
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
});

test("8(g): a BUSY full-auto session is not CI-fix-steered mid-resolution, stale stamp or not", async () => {
  const h = harness({
    session: sess({ status: "running", autoMergeRebaseSteeredAt: 0, autoMergeRebaseCount: 1 }),
    repoEnabled: true,
    fullAuto: true,
    now: OWNERSHIP_TTL_MS * 10,
  });
  h.svc.onGit("s1", dirtyGit({ checks: "failure" }));
  await flush();
  expect(h.events).not.toContainEqual({ steer: CI_FIX_STEER });
});

test("rebaseSteeredAt is CONFLICT-ONLY: stamped on a conflict steer, absent on a behind-only one", async () => {
  // Autopilot's own (non-full-auto) rebase path: nothing reads the stamp for a non-full-auto
  // session (ownedByRebaser's non-full-auto arm uses rebaseCandidate), so it stays conflict-only.
  const conflicting = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    criticEnabled: false,
    now: 5_000,
    prGit: dirtyGit({ checks: "success" }),
  });
  await conflicting.svc.tick();
  await flush();
  expect(conflicting.mergeStateCalls).toContainEqual({
    id: "s1",
    patch: { rebaseCount: 1, rebaseSteeredAt: 5_000 },
  });

  const behind = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    criticEnabled: false,
    now: 5_000,
    prGit: {
      state: "open",
      checks: "success",
      noCi: false,
      headSha: "sha1",
      number: 7,
      deployConfigured: false,
      mergeable: true,
      mergeStateStatus: "behind",
    } as GitState,
  });
  await behind.svc.tick();
  await flush();
  expect(behind.mergeStateCalls).toContainEqual({ id: "s1", patch: { rebaseCount: 1 } });
});

test("considerCi also stands down at rebaseCap (mirrors reEngageCi's gate)", async () => {
  // Once the train caps a conflicting session it stops refreshing rebaseSteeredAt, so ownership
  // lapses and the stand-down stops firing. Without a cap check here the event-driven path takes
  // a spurious CI-fix steer on an already-exhausted session.
  const h = harness({
    session: sess({
      status: "idle",
      autoMergeRebaseSteeredAt: 0,
      autoMergeRebaseCount: 5, // at the cap
    }),
    repoEnabled: true,
    fullAuto: true,
    rebaseCap: 5,
    now: OWNERSHIP_TTL_MS * 10, // stamp long stale → ownership lapsed
  });
  h.svc.onGit("s1", dirtyGit({ checks: "failure" }));
  await flush();
  expect(h.events).not.toContainEqual({ steer: CI_FIX_STEER });
  // And it does NOT pause — considerCi is a sync event handler; the pause is reEngageCi's job.
  expect(h.events.some((e) => e.pause === "s1")).toBe(false);
});

test("considerCi's cap gate is fullAuto-only: a NON-full-auto capped session is never orphaned", async () => {
  // At the cap with a changes_requested verdict, every other actor declines: reEngageRebase bails
  // before its pause (rebaseCandidate returns null), reEngageCi bails on fullAuto, and
  // conflictOwnedByRebaser's non-full-auto arm is false. Suppressing the CI-fix steer here would
  // leave no actor at all — the orphan the ownership gate exists to prevent, via the cap gate.
  const h = harness({
    session: sess({
      status: "idle",
      autoMergeRebaseSteeredAt: 0,
      autoMergeRebaseCount: 5, // at the cap
    }),
    repoEnabled: true,
    fullAuto: false, // NON-full-auto
    criticEnabled: true,
    review: { decision: "changes_requested", findings: ["x"], headSha: "sha1" } as any,
    rebaseCap: 5,
    now: OWNERSHIP_TTL_MS * 10,
  });
  h.svc.onGit("s1", dirtyGit({ checks: "failure" }));
  await flush();
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
});

test("the rebase budget is SHARED across behind and conflict: a capped PR that goes dirty hands back at once", async () => {
  // Deliberate carry-over, documented at the cap gate. resetClearedCounters zeroes the counter
  // whenever a PR reaches clean, so count === rebaseCap means rebaseCap rebases that each failed
  // to leave it clean — the train is already holding at rebase_cap before the conflict appears.
  // Granting a fresh budget on the behind→dirty edge would double worst-case churn on exactly
  // the sessions the cap exists to stop.
  const h = harness({
    // rebaseSteeredAt null proves the budget was earned entirely on the behind path — no conflict
    // rebase has ever been steered for this session.
    session: sess({ status: "idle", autoMergeRebaseCount: 5, autoMergeRebaseSteeredAt: null }),
    repoEnabled: true,
    fullAuto: true,
    rebaseCap: 5,
    prGit: dirtyGit({ checks: "failure" }),
  });
  await h.svc.tick();
  await flush();
  // Handed back immediately, with zero attempts spent on the conflict itself.
  expect(h.events.some((e) => e.pause === "s1")).toBe(true);
  expect(h.events.some((e) => typeof e.steer === "string")).toBe(false);
});

for (const provider of ["claude", "codex"] as const) {
  for (const isolated of [false, true]) {
    test(`Autopilot drives identified ${provider} isolated=${isolated}`, async () => {
      const h = harness({
        session: sess({
          agentProvider: provider,
          isolated,
          status: "done",
          codexLaunchId: "launch",
          providerSessionId: "native",
        }),
        verdict: { kind: "finished", summary: "done" },
      });
      await h.svc.onDone("s1");
      expect(h.classifyCount()).toBeGreaterThan(0);
    });
  }
}

test("Codex capacity: autopilot waits without classifying, pausing or spending a step", async () => {
  let free = false;
  const h = harness({
    session: sess({
      agentProvider: "codex",
      providerSessionId: "thread-one",
      codexLaunchId: "launch-one",
    }),
    verdict: { kind: "gate", summary: "continue" },
    capacity: async () => free,
  });
  await h.svc.onBlock("s1", block());
  expect(h.classifyCount()).toBe(0);
  expect(h.state().autopilotStepCount).toBe(0);
  expect(h.state().autopilotPaused).toBe(false);
  free = true;
  await h.svc.onBlock("s1", block());
  expect(h.classifyCount()).toBe(1);
  expect(h.state().autopilotStepCount).toBe(1);
});

test("Codex capacity review: idle sessions without an eligible action do not request quota", async () => {
  let checks = 0;
  for (const over of [
    { autopilotEnabled: false },
    { autopilotPaused: true },
    { autopilotComplete: true },
    {},
  ]) {
    const h = harness({
      session: sess({ status: "done", ...over }),
      capacity: async () => {
        checks++;
        return false;
      },
    });
    await h.svc.tick();
  }
  expect(checks).toBe(0);
});
test("Codex capacity review: done-edge red CI waits without spending steps or pausing", async () => {
  const h = harness({
    session: sess({ status: "done", auto: true }),
    fullAuto: true,
    openPr: true,
    prGit: git(),
    capacity: async () => false,
  });
  await h.svc.onDone("s1");
  expect(h.state().autopilotStepCount).toBe(0);
  expect(h.state().autopilotPaused).toBe(false);
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("Codex capacity review: paused and already nudged CI events do not create reset demand", async () => {
  let calls = 0;
  const paused = harness({
    session: sess({ autopilotPaused: true }),
    capacity: async () => {
      calls++;
      return true;
    },
  });
  paused.svc.onGit("s1", git());
  await flush();
  expect(calls).toBe(0);
  const active = harness({
    session: sess(),
    capacity: async () => {
      calls++;
      return true;
    },
  });
  active.svc.onGit("s1", git());
  await flush();
  const prior = calls;
  active.svc.onGit("s1", git());
  await flush();
  expect(calls).toBe(prior);
});

// ── Stale verdict under conflict: a verdict on an OLDER head counts as no verdict ────────────
// A conflicting PR gets no CI, so the critic can never re-review it and a verdict on a superseded
// head would otherwise block the rebase steer forever (TASK-2435: changes_requested → fix push →
// base moved → idle 3h).

const CONFLICT_STEER = (h: { events: any[] }) =>
  h.events.some((e) => typeof e.steer === "string" && e.steer.includes("merge conflicts"));

for (const [label, verdict] of [
  ["changes_requested + findings", { decision: "changes_requested", findings: ["x"] }],
  ["error", { decision: "error", findings: [] }],
  ["commented + 0 findings", { decision: "commented", findings: [] }],
  ["commented + findings", { decision: "commented", findings: ["x"] }],
] as const) {
  test(`stale ${label} verdict on a conflicting PR → conflict rebase steer`, async () => {
    const h = harness({
      session: sess({ status: "idle" }),
      repoEnabled: true,
      prGit: dirtyGit(), // head sha1
      review: review({ ...verdict, findings: [...verdict.findings], headSha: "old" }),
    });
    await h.svc.tick();
    await flush();
    expect(CONFLICT_STEER(h)).toBe(true);
    expect(rebased(h, 1)).toBe(true);
  });
}

test("current-head changes_requested on a conflicting PR → NOT steered", async () => {
  const h = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    prGit: dirtyGit(),
    review: review({ decision: "changes_requested", findings: ["x"], headSha: "sha1" }),
  });
  await h.svc.tick();
  await flush();
  expect(CONFLICT_STEER(h)).toBe(false);
});

test("current-head commented + findings on a conflicting PR → NOT steered", async () => {
  const h = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    prGit: dirtyGit(),
    review: review({ findings: ["x"], headSha: "sha1" }),
  });
  await h.svc.tick();
  await flush();
  expect(CONFLICT_STEER(h)).toBe(false);
});

test("red + dirty with a stale verdict: the rebase actor owns it → no CI-fix steer", async () => {
  const h = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    prGit: dirtyGit({ checks: "failure" }),
    review: review({ decision: "changes_requested", findings: ["x"], headSha: "old" }),
  });
  h.svc.onGit("s1", dirtyGit({ checks: "failure" }));
  await flush();
  expect(h.events).not.toContainEqual({ steer: CI_FIX_STEER });
});

// ── onGit conflict fast path: steer on the git edge, not only on the 30s tick ──────────────
// TASK-2491: PR conflicting at creation, no verdict, operator nudged 90s before autopilot did.

function fastPath(over: Partial<Parameters<typeof harness>[0]> = {}) {
  return harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    prGit: dirtyGit(),
    review: null,
    ...over,
  });
}

test("fast path: onGit with a conflicting PR steers a rebase without a tick", async () => {
  const h = fastPath();
  h.svc.onGit("s1", dirtyGit());
  await flush();
  expect(CONFLICT_STEER(h)).toBe(true);
  expect(rebased(h, 1)).toBe(true);
});

test("fast path: same dirty head again → no second steer; a new head → steers again", async () => {
  const h = fastPath();
  h.svc.onGit("s1", dirtyGit());
  h.svc.onGit("s1", dirtyGit({ checks: "pending" }));
  await flush();
  expect(h.events.filter((e) => typeof e.steer === "string")).toHaveLength(1);
  h.svc.onGit("s1", dirtyGit({ headSha: "sha2" }));
  await flush();
  expect(h.events.filter((e) => typeof e.steer === "string")).toHaveLength(2);
});

test("fast path: a running session is not steered", async () => {
  const h = fastPath({ session: sess({ status: "running" }) });
  h.svc.onGit("s1", dirtyGit());
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("fast path: a background-busy resting session is not steered", async () => {
  const h = fastPath({ backgroundBusy: () => true });
  h.svc.onGit("s1", dirtyGit());
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("fast path: turning background-busy inside the capacity wait → no steer, head released", async () => {
  let bg = false;
  const h = fastPath({ capacity: async () => true, backgroundBusy: () => bg });
  h.svc.onGit("s1", dirtyGit());
  bg = true; // a background `git push` started before capacity resolved
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  bg = false;
  h.svc.onGit("s1", dirtyGit()); // same head steers once the shell is gone
  await flush();
  expect(CONFLICT_STEER(h)).toBe(true);
});

test("fast path: a full-auto session is not steered (the train owns it)", async () => {
  const h = fastPath({ fullAuto: true });
  h.svc.onGit("s1", dirtyGit());
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("fast path: a behind-only PR is left to the tick", async () => {
  const pr = greenPr({ mergeStateStatus: "behind" });
  const h = fastPath({ prGit: pr, criticEnabled: false });
  h.svc.onGit("s1", pr);
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("fast path: no capacity → no steer", async () => {
  const h = fastPath({ capacity: async () => false });
  h.svc.onGit("s1", dirtyGit());
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("fast path: PR gone clears the dedup, so the same head steers again", async () => {
  const h = fastPath();
  h.svc.onGit("s1", dirtyGit());
  await flush();
  h.svc.onGit("s1", { state: "none" } as GitState);
  h.svc.onGit("s1", dirtyGit());
  await flush();
  expect(h.events.filter((e) => typeof e.steer === "string")).toHaveLength(2);
});

test("fast path: two git edges inside the capacity wait steer only once", async () => {
  const h = fastPath({ capacity: async () => true });
  h.svc.onGit("s1", dirtyGit());
  h.svc.onGit("s1", dirtyGit({ checks: "pending" }));
  await flush();
  expect(h.events.filter((e) => typeof e.steer === "string")).toHaveLength(1);
});

test("fast path: current-head changes_requested declines — no steer, no attempt counted", async () => {
  const h = fastPath({
    review: review({ decision: "changes_requested", findings: ["x"], headSha: "sha1" }),
  });
  h.svc.onGit("s1", dirtyGit());
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.mergeStateCalls).toHaveLength(0);
});

test("fast path: an ineligible session never reaches the capacity gate", async () => {
  for (const over of [
    { session: sess({ status: "idle", autopilotPaused: true }) },
    { session: sess({ status: "idle", autopilotComplete: true }) },
    { fullAuto: true },
    { review: review({ decision: "changes_requested", findings: ["x"], headSha: "sha1" }) },
  ]) {
    let calls = 0;
    const h = fastPath({
      capacity: async () => {
        calls++;
        return true;
      },
      ...over,
    });
    h.svc.onGit("s1", dirtyGit());
    await flush();
    expect(calls).toBe(0);
    expect(h.events.some((e) => "steer" in e)).toBe(false);
  }
});

// ── fruitless-nudge backoff (#2608) ──────────────────────────────────────────

const steers = (h: ReturnType<typeof harness>) => h.events.filter((e) => "steer" in e);

test("two nudges in a row without tool use → hand back instead of a third", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "gate", summary: "asking to start" },
    toolUseSince: () => false,
  });
  await h.svc.onBlock("s1", block());
  await h.svc.onBlock("s1", block());
  expect(steers(h)).toHaveLength(2);
  expect(h.state().autopilotPaused).toBe(false);
  await h.svc.onBlock("s1", block());
  expect(steers(h)).toHaveLength(2);
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.state().autopilotQuestion).toBe(NUDGE_STALL_MESSAGE);
  expect(h.events).toContainEqual({ pause: "s1", q: NUDGE_STALL_MESSAGE });
});

test("tool use between nudges resets the fruitless streak", async () => {
  let used = false;
  const h = harness({
    session: sess(),
    verdict: { kind: "gate", summary: "asking to start" },
    toolUseSince: () => used,
  });
  await h.svc.onBlock("s1", block());
  await h.svc.onBlock("s1", block()); // fruitless 1
  used = true;
  await h.svc.onBlock("s1", block()); // worked → 0
  used = false;
  await h.svc.onBlock("s1", block()); // fruitless 1 again, still under the cap
  expect(steers(h)).toHaveLength(4);
  expect(h.state().autopilotPaused).toBe(false);
});

test("no hook evidence (null / dep unset) never trips the nudge backoff", async () => {
  for (const toolUseSince of [() => null, undefined]) {
    const h = harness({
      session: sess(),
      verdict: { kind: "gate", summary: "asking to start" },
      toolUseSince,
    });
    for (let i = 0; i < 5; i++) await h.svc.onBlock("s1", block());
    expect(steers(h)).toHaveLength(5);
    expect(h.state().autopilotPaused).toBe(false);
  }
});

test("the open-a-PR steer shares the fruitless streak with the proceed steer", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "finished", summary: "done, no PR" },
    toolUseSince: () => false,
  });
  for (let i = 0; i < 3; i++) await h.svc.onBlock("s1", block(["I'm done."]));
  expect(steers(h)).toEqual([{ steer: OPEN_PR_STEER_MAIN }, { steer: OPEN_PR_STEER_MAIN }]);
  expect(h.state().autopilotQuestion).toBe(NUDGE_STALL_MESSAGE);
});

test("operator re-engage after a stall hand-back re-arms the nudge backoff", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "gate", summary: "asking to start" },
    toolUseSince: () => false,
  });
  for (let i = 0; i < 3; i++) await h.svc.onBlock("s1", block());
  expect(h.state().autopilotPaused).toBe(true);
  h.svc.onStatus("s1", "running"); // operator replied
  expect(h.state().autopilotPaused).toBe(false);
  await h.svc.onBlock("s1", block());
  await h.svc.onBlock("s1", block());
  expect(steers(h)).toHaveLength(4);
  expect(h.state().autopilotPaused).toBe(false);
});

test("a nudge that doesn't land is not counted toward the stall", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "gate", summary: "asking to start" },
    toolUseSince: () => false,
    steerOk: false,
  });
  for (let i = 0; i < 4; i++) await h.svc.onBlock("s1", block());
  expect(h.state().autopilotPaused).toBe(false);
  expect(h.state().autopilotStepCount).toBe(0);
});

test("autopilot still delivers steps to live Claude without a JSONL transcript", async () => {
  const session = sess();
  const service = new SessionService({
    transcriptExists: () => false,
    store: {} as never,
    worktree: {} as never,
    herdr: {} as never,
    namer: () => "x",
  });
  expect(service.canRespawnConversation(session)).toBe(false);
  const h = harness({
    session,
    hasConversation: (s) => service.hasConversation(s),
    verdict: { kind: "gate", summary: "asking to start" },
    paneAlive: true,
  });
  await h.svc.onBlock("s1", block());
  expect(h.events).toContainEqual({ steer: PROCEED_STEER });
  expect(h.events.some((event) => "resume" in event)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(1);
});

test("Codex questions suppress autopilot on both block and done edges", async () => {
  const h = harness({
    session: sess(),
    verdict: { kind: "gate", summary: "start" },
    pendingQuestions: async () => true,
  });
  await h.svc.onBlock("s1", {
    shape: "awaiting-input",
    options: [],
    tail: ["Color?"],
    ask: { toolUseId: "q", questions: [] },
  });
  await h.svc.onDone("s1");
  expect(h.classifyCount()).toBe(0);
  expect(h.events.filter((e) => e.steer)).toEqual([]);
});

test("Codex questions appearing during classification prevent its verdict from steering", async () => {
  let reads = 0;
  const h = harness({
    session: sess(),
    verdict: { kind: "gate", summary: "start" },
    pendingQuestions: async () => ++reads > 1,
  });
  await h.svc.onBlock("s1", block());
  expect(h.classifyCount()).toBe(1);
  expect(h.events.some((e) => "steer" in e || "complete" in e)).toBe(false);
});

test("Codex question guard is rechecked after pane discovery before typing", async () => {
  let reads = 0;
  const h = harness({
    session: sess(),
    verdict: { kind: "gate", summary: "start" },
    pendingQuestions: async () => ++reads >= 4,
  });
  await h.svc.onBlock("s1", block());
  expect(reads).toBe(4);
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

// ─────────────── Red CI re-engages a classifier hand-back (TASK-5045) ───────────────
// The stop classifier paused a full-auto session on a status report while CI was still running.
// CI then went red and every CI actor stood down on the pause, leaving the PR unsteered for hours.
const STATUS_TAIL = "The fix is pushed to PR #929. CI and the critic will re-run on this push.";
const GUARD_MESSAGES = [
  "Autopilot reached its step limit without opening a PR — over to you.",
  CI_CAP_MESSAGE,
  REBASE_CAP_MESSAGE,
  NUDGE_STALL_MESSAGE,
  EMPTY_COMPLETION_MESSAGE,
];
const softPaused = (over: Partial<Session> = {}) =>
  sess({
    status: "done",
    autopilotPaused: true,
    autopilotQuestion: STATUS_TAIL,
    autopilotStepCount: 3,
    ...over,
  });
const ciSteers = (events: any[]) => events.filter((e) => e.steer === CI_FIX_STEER);

for (const [entry, fire] of [
  ["onGit", (h: ReturnType<typeof harness>) => h.svc.onGit("s1", git())],
  ["tick", (h: ReturnType<typeof harness>) => void h.svc.tick()],
] as const) {
  test(`classifier pause + red head: ${entry} steers once, clears the pause, keeps the budget`, async () => {
    const h = harness({
      session: softPaused(),
      repoEnabled: true,
      fullAuto: true,
      openPr: true,
      prGit: git(),
    });
    fire(h);
    await flush();
    expect(ciSteers(h.events)).toHaveLength(1);
    expect(h.state().autopilotPaused).toBe(false);
    expect(h.state().autopilotQuestion).toBeNull();
    expect(h.state().autopilotStepCount).toBe(4);
    // The steer's own `running` edge must not refresh the budget, or the CI loop never caps.
    h.svc.onStatus("s1", "running");
    expect(h.state().autopilotStepCount).toBe(4);
  });

  test(`guard pauses + red head: ${entry} never steers and leaves the hand-back alone`, async () => {
    for (const question of GUARD_MESSAGES) {
      const h = harness({
        session: softPaused({ autopilotQuestion: question }),
        repoEnabled: true,
        fullAuto: true,
        prGit: git(),
      });
      fire(h);
      await flush();
      expect(h.events.some((e) => "steer" in e)).toBe(false);
      expect(h.state().autopilotPaused).toBe(true);
      expect(h.state().autopilotQuestion).toBe(question);
    }
  });

  test(`landing repair handed back + red head: ${entry} never steers, flags unchanged`, async () => {
    for (const over of [
      { autopilotPaused: false, autopilotComplete: true, autopilotQuestion: "done" },
      { autopilotPaused: true, autopilotComplete: false, autopilotQuestion: STATUS_TAIL },
    ]) {
      const h = harness({
        session: softPaused({ landingRepair: true, ...over }),
        repoEnabled: true,
        fullAuto: true,
        prGit: git(),
      });
      fire(h);
      await flush();
      expect(h.events.some((e) => "steer" in e)).toBe(false);
      expect(h.state().autopilotPaused).toBe(over.autopilotPaused);
      expect(h.state().autopilotComplete).toBe(over.autopilotComplete);
      expect(h.state().autopilotQuestion).toBe(over.autopilotQuestion);
    }
  });
}

test("complete + red head held by the critic: the tick after the hold lifts steers", async () => {
  let held = true;
  const h = harness({
    session: softPaused({ autopilotPaused: false, autopilotComplete: true }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    criticReviewing: () => held,
  });
  h.svc.onGit("s1", git());
  await h.svc.tick();
  await flush();
  expect(ciSteers(h.events)).toHaveLength(0);
  expect(h.state().autopilotComplete).toBe(true);
  held = false;
  await h.svc.tick();
  await flush();
  expect(ciSteers(h.events)).toHaveLength(1);
  expect(h.state().autopilotComplete).toBe(false);
});

test("classifier pause at the step cap + red head: no steer, becomes a guard pause", async () => {
  const h = harness({
    session: softPaused({ autopilotStepCount: 10 }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
  });
  await h.svc.tick();
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotQuestion).toBe(CI_CAP_MESSAGE);
});

test("pending native question: no steer, still paused, steers on a later tick", async () => {
  let asked = true;
  const h = harness({
    session: softPaused(),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    pendingQuestions: async () => asked,
  });
  await h.svc.tick();
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.state().autopilotStepCount).toBe(3);
  asked = false;
  await h.svc.tick();
  await flush();
  expect(ciSteers(h.events)).toHaveLength(1);
});

test("blocked or background-busy classifier pause + red edge: no steer, then tick steers", async () => {
  // A steer's CR would answer the highlighted option of a yes-no prompt (#2281).
  const blocked = harness({
    session: softPaused({ status: "blocked" }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    capacity: async () => {
      throw new Error("a blocked session must not reach the capacity gate");
    },
  });
  blocked.svc.onGit("s1", git());
  await flush();
  expect(blocked.events.some((e) => "steer" in e)).toBe(false);
  expect(blocked.state().autopilotPaused).toBe(true);
  expect(blocked.state().autopilotQuestion).toBe(STATUS_TAIL);

  let busy = true;
  const shell = harness({
    session: softPaused(),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    backgroundBusy: () => busy,
  });
  shell.svc.onGit("s1", git());
  await flush();
  expect(shell.events.some((e) => "steer" in e)).toBe(false);
  expect(shell.state().autopilotPaused).toBe(true);
  busy = false;
  await shell.svc.tick();
  await flush();
  expect(ciSteers(shell.events)).toHaveLength(1);
});

test("steer not landed: hand-back restored, attempt counted, retries until CI_CAP_MESSAGE", async () => {
  const h = harness({
    session: softPaused({ autopilotStepCount: 8 }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    steerOk: false,
  });
  await h.svc.tick();
  await flush();
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.state().autopilotQuestion).toBe(STATUS_TAIL);
  expect(h.state().autopilotStepCount).toBe(9);
  await h.svc.tick();
  await flush();
  expect(ciSteers(h.events)).toHaveLength(2);
  expect(h.state().autopilotStepCount).toBe(10);
  await h.svc.tick();
  await flush();
  expect(ciSteers(h.events)).toHaveLength(2);
  expect(h.state().autopilotQuestion).toBe(CI_CAP_MESSAGE);
});

test("complete session reaching a cap: the guard pause replaces the completion", async () => {
  const ciCap = harness({
    session: softPaused({
      autopilotPaused: false,
      autopilotComplete: true,
      autopilotStepCount: 9,
    }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    steerOk: false,
  });
  await ciCap.svc.tick();
  await flush();
  expect(ciCap.state().autopilotComplete).toBe(true); // failed attempt restored the completion
  expect(ciCap.state().autopilotStepCount).toBe(10);
  await ciCap.svc.tick();
  await flush();
  expect(ciCap.state().autopilotPaused).toBe(true);
  expect(ciCap.state().autopilotComplete).toBe(false);
  expect(ciCap.state().autopilotQuestion).toBe(CI_CAP_MESSAGE);

  const rebaseCap = harness({
    session: softPaused({
      autopilotPaused: false,
      autopilotComplete: true,
      autoMergeRebaseCount: 5,
    }),
    repoEnabled: true,
    fullAuto: true,
    prGit: git({ mergeStateStatus: "behind" }),
  });
  await rebaseCap.svc.tick();
  await flush();
  expect(rebaseCap.state().autopilotPaused).toBe(true);
  expect(rebaseCap.state().autopilotComplete).toBe(false);
  expect(rebaseCap.state().autopilotQuestion).toBe(REBASE_CAP_MESSAGE);
});

test("steer rejected: hand-back restored and the attempt counted", async () => {
  const h = harness({
    session: softPaused(),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    paneAlive: false,
  });
  (h.svc as any).deps.resume = async () => {
    throw new Error("herdr down");
  };
  await h.svc.tick();
  await flush();
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.state().autopilotQuestion).toBe(STATUS_TAIL);
  expect(h.state().autopilotStepCount).toBe(4);
});

test("native question arriving during a failed steer: restored, attempt not counted", async () => {
  let calls = 0;
  const h = harness({
    session: softPaused(),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    // Preflight and the re-reads inside sendSteer see none; only the post-failure read sees it.
    pendingQuestions: async () => ++calls > 3,
    steerOk: false,
  });
  await h.svc.tick();
  await flush();
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.state().autopilotStepCount).toBe(3);
});

test("operator re-engaging during a failed steer keeps the pause cleared", async () => {
  const h = harness({
    session: softPaused(),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
  });
  (h.svc as any).deps.steer = async () => {
    h.svc["deps"].store.setAutopilotState("s1", {});
    (h.svc as any).isBackgroundBusy = () => true;
    return false;
  };
  await h.svc.tick();
  await flush();
  expect(h.state().autopilotPaused).toBe(false);
});

test("a tick during an in-flight reclaim does not double-steer", async () => {
  let release!: (ok: boolean) => void;
  const h = harness({
    session: softPaused(),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
  });
  let steers = 0;
  (h.svc as any).deps.steer = () => {
    steers++;
    return new Promise<boolean>((r) => (release = r));
  };
  await h.svc.tick();
  await flush();
  await h.svc.tick();
  await flush();
  expect(steers).toBe(1);
  release(true);
  await flush();
  expect(h.state().autopilotStepCount).toBe(4);
});

test("landed steer, re-paused on the same red head: no repeat until a rerun or new head", async () => {
  const h = harness({
    session: softPaused(),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
  });
  await h.svc.tick();
  await flush();
  h.svc["deps"].store.setAutopilotState("s1", { paused: true, question: STATUS_TAIL });
  await h.svc.tick();
  await flush();
  expect(ciSteers(h.events)).toHaveLength(1);
  expect(h.state().autopilotPaused).toBe(true);
  h.svc.onGit("s1", git({ checks: "pending" })); // rerun on the same head
  h.svc.onGit("s1", git());
  await flush();
  expect(ciSteers(h.events)).toHaveLength(2);
});

test("re-paused on a head already reclaimed: tick records no capacity demand", async () => {
  let capacityCalls = 0;
  const h = harness({
    session: softPaused(),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
    capacity: async () => {
      capacityCalls++;
      return true;
    },
  });
  await h.svc.tick();
  await flush();
  h.svc["deps"].store.setAutopilotState("s1", { paused: true, question: STATUS_TAIL });
  capacityCalls = 0;
  await h.svc.tick();
  await flush();
  expect(capacityCalls).toBe(0);
});

test("noteCiSteered on a classifier pause: no duplicate steer, attempt not counted", async () => {
  const h = harness({
    session: softPaused(),
    repoEnabled: true,
    fullAuto: true,
    prGit: git(),
  });
  h.svc.noteCiSteered("s1", "sha1");
  expect(h.state().autopilotStepCount).toBe(3);
  await h.svc.tick();
  await flush();
  expect(ciSteers(h.events)).toHaveLength(0);
});

test("full-auto open PR: unknown does not pause, question does", async () => {
  const unknown = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    openPr: true,
    prGit: git({ checks: "pending" }),
    verdict: { kind: "unknown", summary: STATUS_TAIL },
  });
  await unknown.svc.onDone("s1");
  expect(unknown.state().autopilotPaused).toBe(false);
  expect(unknown.state().autopilotQuestion).toBeNull();

  const question = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    openPr: true,
    prGit: git({ checks: "pending" }),
    verdict: { kind: "question", summary: "Which one?" },
  });
  await question.svc.onDone("s1");
  expect(question.state().autopilotPaused).toBe(true);
  expect(question.state().autopilotQuestion).toBe("Which one?");
});

test("full-auto open PR: complete does not mark complete, except a landing repair", async () => {
  const task = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    openPr: true,
    prGit: git({ checks: "pending" }),
    verdict: { kind: "complete", summary: "Delivered" },
  });
  await task.svc.onDone("s1");
  expect(task.state().autopilotComplete).toBe(false);

  const repair = harness({
    session: sess({ status: "done", landingRepair: true }),
    repoEnabled: true,
    fullAuto: true,
    openPr: true,
    prGit: git({ checks: "pending" }),
    verdict: { kind: "complete", summary: "Delivered" },
  });
  await repair.svc.onDone("s1");
  expect(repair.state().autopilotComplete).toBe(true);
});

test("no PR: unknown still pauses", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    verdict: { kind: "unknown", summary: STATUS_TAIL },
  });
  await h.svc.onDone("s1");
  expect(h.state().autopilotPaused).toBe(true);
});

test("every classified stop logs its verdict and PR state", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    openPr: true,
    prGit: git({ checks: "pending" }),
    verdict: { kind: "unknown", summary: "" },
  });
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    await h.svc.onDone("s1");
  } finally {
    console.log = orig;
  }
  expect(lines).toContain("[autopilot] verdict TASK-01 kind=unknown pr=open");
});

// ── #3831: a CI run that failed before any job gets its own steer ─────────────────────────────

const startupRed = (): GitState =>
  git({
    jobs: [
      {
        name: "CI",
        state: "failure",
        url: "https://github.com/o/r/actions/runs/42672130324",
        startupFailure: true,
      },
    ],
  });

test("#3831 onGit: a start-failure red head gets the start-failure steer, not CI_FIX_STEER", async () => {
  const h = harness({ session: sess({ status: "running" }), repoEnabled: true });
  h.svc.onGit("s1", startupRed());
  await flush();
  expect(h.events).toContainEqual({ steer: ciStartupSteer(startupRed())! });
  expect(h.events.some((e) => e.steer === CI_FIX_STEER)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(1);
});

test("#3831 tick: the idle re-engage steers the start-failure text", async () => {
  const h = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    prGit: startupRed(),
    verdict: { kind: "finished", summary: "done" },
  });
  await h.svc.tick();
  await flush();
  expect(h.events).toContainEqual({ steer: ciStartupSteer(startupRed())! });
  expect(h.events.some((e) => e.steer === CI_FIX_STEER)).toBe(false);
});

test("#3831 reclaim: a soft-paused session on a start-failure head is reclaimed with that steer", async () => {
  const h = harness({
    session: softPaused(),
    repoEnabled: true,
    fullAuto: true,
    openPr: true,
    prGit: startupRed(),
  });
  h.svc.onGit("s1", startupRed());
  await flush();
  expect(h.events.filter((e) => e.steer === ciStartupSteer(startupRed()))).toHaveLength(1);
  expect(ciSteers(h.events)).toHaveLength(0);
});

// ── #4146: PR Steward defer ──────────────────────────────────────────────────────────────────

const watched = { claudeShip: { stewardWatching: true } };

test("#4146: Steward watching + defer on → no CI-fix steer on the edge; label removal re-steers", async () => {
  const h = harness({ session: sess({ status: "idle" }), repoEnabled: true, stewardDefer: true });
  h.svc.onGit("s1", git(watched));
  await flush();
  expect(h.events.some((e) => e.steer === CI_FIX_STEER)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(0);
  h.svc.onGit("s1", git()); // same red head, label gone
  await flush();
  expect(h.events.filter((e) => e.steer === CI_FIX_STEER)).toHaveLength(1);
});

test("#4146: defer off → a Steward-watched red PR is steered as before", async () => {
  const h = harness({ session: sess({ status: "idle" }), repoEnabled: true });
  h.svc.onGit("s1", git(watched));
  await flush();
  expect(h.events).toContainEqual({ steer: CI_FIX_STEER });
});

test("#4146: idle tick on a Steward-watched red PR claims without steering, bumping or pausing", async () => {
  const o = {
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    stewardDefer: true,
    prGit: git(watched) as GitState | null,
  };
  const h = harness(o);
  for (let i = 0; i < 12; i++) h.svc.tick();
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  expect(h.state().autopilotStepCount).toBe(0);
  expect(h.state().autopilotPaused).toBe(false);
  o.prGit = git(); // label removed
  h.svc.tick();
  await flush();
  expect(h.events.filter((e) => e.steer === CI_FIX_STEER)).toHaveLength(1);
});

test("#4146: conflicting PR under Steward → no rebase steer on edge or tick; label removal steers", async () => {
  const o = {
    session: sess({ status: "idle" }),
    repoEnabled: true,
    criticEnabled: false,
    stewardDefer: true,
    prGit: dirtyGit(watched) as GitState | null,
    review: null,
  };
  const h = harness(o);
  h.svc.onGit("s1", dirtyGit(watched));
  await h.svc.tick();
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
  o.prGit = dirtyGit();
  await h.svc.tick();
  await flush();
  const steer = h.events.find((e) => typeof e.steer === "string")?.steer as string;
  expect(steer).toContain("merge conflicts");
});

test("#4146: a behind PR under Steward gets no rebase steer", async () => {
  const h = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    criticEnabled: false,
    stewardDefer: true,
    prGit: git({ checks: "success", mergeStateStatus: "behind", ...watched }),
    review: null,
  });
  await h.svc.tick();
  await flush();
  expect(h.events.some((e) => "steer" in e)).toBe(false);
});

test("#4146: holdsCriticWhenBehind drops under Steward; rebasesWhenBehind (base-drift) does not", () => {
  const o = {
    session: sess({ status: "idle" }),
    repoEnabled: true,
    fullAuto: true,
    stewardDefer: true,
    prGit: git({ checks: "success", ...watched }) as GitState | null,
  };
  const h = harness(o);
  expect(h.svc.rebasesWhenBehind(h.state())).toBe(true);
  expect(h.svc.holdsCriticWhenBehind(h.state())).toBe(false);
  o.prGit = git({ checks: "success" });
  expect(h.svc.holdsCriticWhenBehind(h.state())).toBe(true);
});

test("#4146: a Steward-held red PR never reaches the capacity gate (edge or tick)", async () => {
  let asked = 0;
  const capacity = async () => {
    asked++;
    return true;
  };
  const edge = harness({
    session: sess({ status: "idle" }),
    repoEnabled: true,
    stewardDefer: true,
    capacity,
  });
  edge.svc.onGit("s1", git(watched));
  const tick = harness({
    session: sess({ status: "done" }),
    repoEnabled: true,
    fullAuto: true,
    stewardDefer: true,
    capacity,
    prGit: git(watched),
  });
  await tick.svc.tick();
  await flush();
  expect(asked).toBe(0);
  expect([...edge.events, ...tick.events].some((e) => "steer" in e)).toBe(false);
});

// ───────────────────── check-pass completion gate (#4584) ─────────────────────
// After the diff gate, an auto session's no-PR `complete` also needs a stop-gate pass recorded on
// the current head (when the repo has a check). Missing → one re-prompt, then needs-human.

function withCheckPass(h: ReturnType<typeof harness>, answer: "none" | "pass" | "missing") {
  const calls: string[] = [];
  (h.svc as any).deps.checkPass = async (id: string) => {
    calls.push(id);
    return answer;
  };
  return calls;
}

test("check-pass gate: missing first time → CHECK_PASS_MISSING_STEER, reprompt count 1", async () => {
  const h = harness({
    session: sess({ auto: true, status: "done", completionRepromptCount: 0 }),
    verdict: { kind: "complete", summary: "All done." },
    repoEnabled: true,
    hasDiff: true,
  });
  withCheckPass(h, "missing");
  await h.svc.onDone("s1");
  expect(h.events).toContainEqual({ steer: CHECK_PASS_MISSING_STEER });
  expect(h.state().completionRepromptCount).toBe(1);
  expect(h.state().autopilotComplete).toBe(false);
  expect(h.state().autopilotPaused).toBe(false);
});

test("check-pass gate: missing after the re-prompt → needs-human naming the missing check pass", async () => {
  const h = harness({
    session: sess({ auto: true, status: "done", completionRepromptCount: 1 }),
    verdict: { kind: "complete", summary: "All done." },
    repoEnabled: true,
    hasDiff: true,
  });
  withCheckPass(h, "missing");
  await h.svc.onDone("s1");
  expect(h.events).toContainEqual({ pause: "s1", q: CHECK_PASS_MISSING_MESSAGE });
  expect(CHECK_PASS_MISSING_MESSAGE).toContain("no passing check");
  expect(h.events.some((e: any) => "steer" in e)).toBe(false);
  expect(h.state().autopilotPaused).toBe(true);
  expect(h.state().autopilotComplete).toBe(false);
});

test.each(["pass", "none"] as const)(
  "check-pass gate: %s → completes as before",
  async (answer) => {
    const h = harness({
      session: sess({ auto: true, status: "done" }),
      verdict: { kind: "complete", summary: "All done." },
      repoEnabled: true,
      hasDiff: true,
    });
    const calls = withCheckPass(h, answer);
    await h.svc.onDone("s1");
    expect(calls).toEqual(["s1"]);
    expect(h.events).toContainEqual({ complete: "s1", summary: "All done." });
    expect(h.state().autopilotComplete).toBe(true);
    expect(h.state().completionRepromptCount).toBe(0);
  },
);

test.each([
  ["attended", { auto: false }, true],
  ["landingRepair", { auto: true, landingRepair: true }, true],
  ["empty diff", { auto: true }, false],
] as const)("check-pass gate: %s → checkPass never consulted", async (_label, over, diff) => {
  const h = harness({
    session: sess({ status: "done", ...over }),
    verdict: { kind: "complete", summary: "All done." },
    repoEnabled: true,
    hasDiff: diff,
  });
  const calls = withCheckPass(h, "missing");
  await h.svc.onDone("s1");
  expect(calls).toEqual([]);
  if (diff) expect(h.events).toContainEqual({ complete: "s1", summary: "All done." });
  else expect(h.events).toContainEqual({ steer: EMPTY_COMPLETION_STEER });
});

test("check-pass gate: PR exists → checkPass never consulted, completes", async () => {
  const h = harness({
    session: sess({ auto: true, status: "done" }),
    verdict: { kind: "complete", summary: "PR already open." },
    repoEnabled: true,
    openPr: true,
    fullAuto: true,
  });
  const calls = withCheckPass(h, "missing");
  await h.svc.onDone("s1");
  expect(calls).toEqual([]);
  expect(h.events).toContainEqual({ complete: "s1", summary: "PR already open." });
});

test("openPrSteer for an Entire repo appends how to open the change there (#4758)", () => {
  const plain = openPrSteer(false, "main");
  const steer = openPrSteer(false, "main", { agentProvider: "claude" });
  expect(steer.startsWith(`${plain} `)).toBe(true);
  expect(steer).toContain("`open_pr` tool");
  const codex = openPrSteer(false, "main", { agentProvider: "codex" });
  expect(codex).not.toContain("open_pr");
  expect(codex).toContain("ask the operator");
});
