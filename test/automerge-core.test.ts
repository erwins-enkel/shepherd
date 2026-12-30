import { test, expect } from "bun:test";
import {
  computeMerge,
  mergeWaitReason,
  REBASE_DEDUP_TTL_MS,
  type MergeRepoState,
  type MergeSessionView,
} from "../src/automerge-core";

function sess(o: Partial<MergeSessionView> = {}): MergeSessionView {
  return {
    id: "s1",
    desig: "TASK-01",
    state: "open",
    checks: "success",
    noCi: false,
    noCiHold: false,
    mergeable: true,
    number: 7,
    headSha: "h1",
    behind: false,
    reviewDecision: null,
    reviewHeadSha: null,
    isDraft: false,
    humanApproved: false,
    findings: [],
    rebaseCount: 0,
    rebaseSteeredHead: null,
    rebaseSteeredAt: null,
    busy: false,
    mergeBlocked: false,
    stacked: false,
    migrations: false,
    manualSteps: [],
    manualStepsAckedAt: null,
    ...o,
  };
}
function state(sessions: MergeSessionView[], o: Partial<MergeRepoState> = {}): MergeRepoState {
  return {
    enabled: true,
    criticEnabled: false,
    draftMode: false,
    signoffAuthority: "human",
    rebaseCap: 5,
    now: 0,
    sessions,
    ...o,
  };
}

test("disabled → hold", () => {
  expect(computeMerge(state([sess()], { enabled: false })).kind).toBe("hold");
});

test("open+green+mergeable+current → merge (critic off)", () => {
  const d = computeMerge(state([sess()]));
  expect(d).toEqual({ kind: "merge", sessionId: "s1", prNumber: 7, headSha: "h1" });
});

test("open+green+mergeable but branch-protection blocked → hold", () => {
  const d = computeMerge(state([sess({ mergeStateStatus: "blocked" })]));
  expect(d).toEqual({ kind: "hold", reason: { code: "idle" } });
});

test("no-CI repo (noCi + checks:none) opted in to mergeWithoutCi → merge", () => {
  // A GitHub repo with zero workflows reports checks:"none" forever; with noCi it's mergeable.
  const d = computeMerge(state([sess({ checks: "none", noCi: true })]));
  expect(d).toEqual({ kind: "merge", sessionId: "s1", prNumber: 7, headSha: "h1" });
});

test("#3104: no-CI repo WITHOUT the opt-in → hold, waits as no_ci", () => {
  const s = sess({ checks: "none", noCi: true, noCiHold: true });
  expect(computeMerge(state([s])).kind).toBe("hold");
  expect(mergeWaitReason(s, state([s]))).toBe("no_ci");
});

test("#3221: checksAbsent turns a CI repo's checks:none into checks_absent", () => {
  const s = sess({ checks: "none", checksAbsent: true });
  expect(mergeWaitReason(s, state([s]))).toBe("checks_absent");
  expect(computeMerge(state([s])).kind).toBe("hold");
  const t = sess({ checks: "none" });
  expect(mergeWaitReason(t, state([t]))).toBe("checks_pending");
});

test("#4653: checksSkipped (filters provably skip the PR) clears checks:none → merge", () => {
  const s = sess({
    checks: "none",
    checksAbsent: true,
    checksSkipped: true,
    mergeStateStatus: "clean",
  });
  expect(mergeWaitReason(s, state([s]))).toBeNull();
  expect(computeMerge(state([s]))).toEqual({
    kind: "merge",
    sessionId: "s1",
    prNumber: 7,
    headSha: "h1",
  });
  // A skipped PR that falls behind is rebased like a green one.
  const b = sess({ checks: "none", checksAbsent: true, checksSkipped: true, behind: true });
  expect(computeMerge(state([b])).kind).toBe("rebase");
  // checksSkipped only clears checks:"none" — never red CI.
  const red = sess({ checks: "failure", checksSkipped: true });
  expect(mergeWaitReason(red, state([red]))).toBe("checks_failed");
});

test("#4653: a skipped head whose critic waits for cleared CI holds as checks_absent", () => {
  const skipped = { checks: "none" as const, checksAbsent: true, checksSkipped: true };
  const critic = { criticEnabled: true };
  const stuck = sess({ ...skipped, criticNeedsCi: true });
  expect(mergeWaitReason(stuck, state([stuck], critic))).toBe("checks_absent");
  expect(computeMerge(state([stuck], critic)).kind).toBe("hold");
  // A critic that starts on rest (no criticNeedsCi) is simply still due.
  const due = sess(skipped);
  expect(mergeWaitReason(due, state([due], critic))).toBe("critic_pending");
  // Once a verdict for this head exists, criticNeedsCi no longer matters.
  const reviewed = sess({
    ...skipped,
    criticNeedsCi: true,
    reviewDecision: "commented",
    reviewHeadSha: "h1",
  });
  expect(computeMerge(state([reviewed], critic)).kind).toBe("merge");
});

test("#3831: TASK-2966's PR — a CI run that failed before any job waits as checks_failed, not checks_absent", () => {
  // The live view: CI repo, clean, current, clean critic verdict for this head. Raw rollup was
  // empty (checks_absent); the start-failure overlay reads it as red CI instead.
  const live = {
    number: 34,
    headSha: "9b5426b",
    mergeStateStatus: "clean" as const,
    reviewDecision: "commented" as const,
    reviewHeadSha: "9b5426b",
  };
  const critic = { criticEnabled: true };
  const raw = sess({ ...live, checks: "none", checksAbsent: true });
  expect(mergeWaitReason(raw, state([raw], critic))).toBe("checks_absent");
  const red = sess({ ...live, checks: "failure" });
  expect(mergeWaitReason(red, state([red], critic))).toBe("checks_failed");
  expect(computeMerge(state([red], critic)).kind).toBe("hold");
  // Once the re-run is green, the same PR lands on the next pump.
  const green = sess({ ...live, checks: "success" });
  expect(computeMerge(state([green], critic))).toEqual({
    kind: "merge",
    sessionId: "s1",
    prNumber: 34,
    headSha: "9b5426b",
  });
});

test("#3104: noCiHold never holds a green PR (repo gained CI)", () => {
  const d = computeMerge(state([sess({ checks: "success", noCi: true, noCiHold: true })]));
  expect(d).toEqual({ kind: "merge", sessionId: "s1", prNumber: 7, headSha: "h1" });
});

test("#3104: a pending critic verdict reads before no_ci", () => {
  const s = sess({ checks: "none", noCi: true, noCiHold: true });
  expect(mergeWaitReason(s, state([s], { criticEnabled: true }))).toBe("critic_pending");
});

test("#3104: noCiHold still lets the train rebase a behind no-CI PR", () => {
  const d = computeMerge(
    state([sess({ checks: "none", noCi: true, noCiHold: true, behind: true })]),
  );
  expect(d.kind).toBe("rebase");
});

test("checks:none WITHOUT noCi → hold (CI repo pre-green, not merged)", () => {
  expect(computeMerge(state([sess({ checks: "none", noCi: false })])).kind).toBe("hold");
});

test("no-CI repo but not mergeable → rebase (mergeable gate still bites)", () => {
  expect(computeMerge(state([sess({ checks: "none", noCi: true, mergeable: false })]))).toEqual({
    kind: "rebase",
    sessionId: "s1",
    headSha: "h1",
    conflict: false,
  });
});

test("behind → rebase", () => {
  expect(computeMerge(state([sess({ behind: true })]))).toEqual({
    kind: "rebase",
    sessionId: "s1",
    headSha: "h1",
    conflict: false,
  });
});

test("conflicting (mergeable false) → rebase", () => {
  expect(computeMerge(state([sess({ mergeable: false })]))).toEqual({
    kind: "rebase",
    sessionId: "s1",
    headSha: "h1",
    conflict: false,
  });
});

test("behind unknown (null) → hold, never merge", () => {
  const d = computeMerge(state([sess({ behind: null })]));
  expect(d).toEqual({ kind: "hold", reason: { code: "idle" } });
});

test("not green → hold", () => {
  expect(computeMerge(state([sess({ checks: "pending" })])).kind).toBe("hold");
});

test("rebase cap exceeded → hold with reason", () => {
  const d = computeMerge(state([sess({ behind: true, rebaseCount: 5 })]));
  expect(d).toEqual({
    kind: "hold",
    reason: { code: "rebase_cap", detail: "TASK-01", sessionId: "s1" },
  });
});

test("critic on: no clean verdict for head → hold", () => {
  expect(computeMerge(state([sess()], { criticEnabled: true })).kind).toBe("hold"); // reviewDecision null
  expect(
    computeMerge(
      state([sess({ reviewDecision: "commented", reviewHeadSha: "h1" })], { criticEnabled: true }),
    ),
  ).toEqual({ kind: "merge", sessionId: "s1", prNumber: 7, headSha: "h1" });
});

test("critic blocking → hold", () => {
  expect(
    computeMerge(
      state([sess({ reviewDecision: "changes_requested", reviewHeadSha: "h1" })], {
        criticEnabled: true,
      }),
    ).kind,
  ).toBe("hold");
});

test("next-in-line: merge first eligible, others ignored this tick", () => {
  const d = computeMerge(state([sess({ id: "a", behind: true }), sess({ id: "b" })]));
  // 'a' needs rebase but 'b' is ready → we prefer merges, so 'b' merges.
  expect(d).toEqual({ kind: "merge", sessionId: "b", prNumber: 7, headSha: "h1" });
});

test("critic on: verdict for a stale head → hold (must not merge)", () => {
  const d = computeMerge(
    state([sess({ reviewDecision: "commented", reviewHeadSha: "OLD" })], { criticEnabled: true }),
  );
  expect(d.kind).toBe("hold"); // verdict is for an older head than headSha "h1"
});

test("critic on: behind with a verdict on an OLDER head → rebase (critic is held while behind)", () => {
  const d = computeMerge(
    state([sess({ behind: true, reviewDecision: "commented", reviewHeadSha: "OLD" })], {
      criticEnabled: true,
    }),
  );
  expect(d.kind).toBe("rebase");
});

// ── rebase-outstanding guard (Fix 1) ────────────────────────────────────────────

test("rebase already steered for this head → hold idle (no re-steer)", () => {
  const d = computeMerge(state([sess({ behind: true, headSha: "h1", rebaseSteeredHead: "h1" })]));
  expect(d).toEqual({ kind: "hold", reason: { code: "idle" } });
});

test("rebase steered for an OLD head + still behind → rebase the new head", () => {
  const d = computeMerge(state([sess({ behind: true, headSha: "h2", rebaseSteeredHead: "h1" })]));
  expect(d).toEqual({ kind: "rebase", sessionId: "s1", headSha: "h2", conflict: false });
});

// ── merge-blocked backoff (Fix 6) ───────────────────────────────────────────────

test("mergeBlocked → skipped; a ready sibling merges instead", () => {
  const d = computeMerge(
    state([sess({ id: "a", mergeBlocked: true }), sess({ id: "b", headSha: "hB" })]),
  );
  expect(d).toEqual({ kind: "merge", sessionId: "b", prNumber: 7, headSha: "hB" });
});

test("mergeBlocked lone session → hold (not merged)", () => {
  const d = computeMerge(state([sess({ mergeBlocked: true })]));
  expect(d.kind).toBe("hold");
});

// ── draftMode sign-off backstop (defense-in-depth; draft repos force auto-merge off) ────────

test("draftMode unsigned → readyToMerge false even when otherwise ready", () => {
  const d = computeMerge(
    state([sess({ humanApproved: false })], { draftMode: true, signoffAuthority: "human" }),
  );
  expect(d).toEqual({ kind: "hold", reason: { code: "idle" } });
});

test("draftMode signed (human) → merge", () => {
  const d = computeMerge(
    state([sess({ humanApproved: true })], { draftMode: true, signoffAuthority: "human" }),
  );
  expect(d).toEqual({ kind: "merge", sessionId: "s1", prNumber: 7, headSha: "h1" });
});

test("draftMode signed (clean critic) → merge", () => {
  const d = computeMerge(
    state([sess({ reviewDecision: "commented", reviewHeadSha: "h1", findings: [] })], {
      draftMode: true,
      signoffAuthority: "critic",
    }),
  );
  expect(d).toEqual({ kind: "merge", sessionId: "s1", prNumber: 7, headSha: "h1" });
});

test("draftMode + needsRebase skips an unsigned draft (no CI churn)", () => {
  const d = computeMerge(
    state([sess({ behind: true, humanApproved: false })], {
      draftMode: true,
      signoffAuthority: "human",
    }),
  );
  expect(d).toEqual({ kind: "hold", reason: { code: "idle" } }); // not "rebase"
});

test("draftMode + signed + behind → rebase (signed drafts still rebase to stay current)", () => {
  const d = computeMerge(
    state([sess({ behind: true, humanApproved: true })], {
      draftMode: true,
      signoffAuthority: "human",
    }),
  );
  expect(d).toEqual({ kind: "rebase", sessionId: "s1", headSha: "h1", conflict: false });
});

// ── manual operator steps gate (#1060) ──────────────────────────────────────────

const step = (text: string, postMerge = false) => ({ id: "ms1", text, postMerge });

test("gate ON: otherwise-ready PR with an un-acked non-POST-MERGE step → manual_steps hold (not merge)", () => {
  const d = computeMerge(state([sess({ manualSteps: [step("flip the flag")] })]));
  expect(d).toEqual({
    kind: "hold",
    reason: { code: "manual_steps", detail: "TASK-01", sessionId: "s1" },
  });
});

test("gate CLEARED by ack: manualStepsAckedAt set → merge proceeds", () => {
  const d = computeMerge(
    state([sess({ manualSteps: [step("flip the flag")], manualStepsAckedAt: 123 })]),
  );
  expect(d).toEqual({ kind: "merge", sessionId: "s1", prNumber: 7, headSha: "h1" });
});

test("POST-MERGE-only steps never block → merge proceeds", () => {
  const d = computeMerge(
    state([sess({ manualSteps: [step("run the backfill", true)], manualStepsAckedAt: null })]),
  );
  expect(d).toEqual({ kind: "merge", sessionId: "s1", prNumber: 7, headSha: "h1" });
});

test("manual_steps hold requires otherwise-ready: a NOT-green PR with steps → idle hold, not manual_steps", () => {
  const d = computeMerge(
    state([sess({ checks: "pending", manualSteps: [step("flip the flag")] })]),
  );
  expect(d).toEqual({ kind: "hold", reason: { code: "idle" } });
});

test("manual_steps hold requires otherwise-ready: a BEHIND PR with steps → rebase, not manual_steps", () => {
  const d = computeMerge(state([sess({ behind: true, manualSteps: [step("flip the flag")] })]));
  expect(d).toEqual({ kind: "rebase", sessionId: "s1", headSha: "h1", conflict: false });
});

test("held-on-steps PR is skipped while a ready sibling merges first", () => {
  const d = computeMerge(
    state([
      sess({ id: "a", manualSteps: [step("flip the flag")] }),
      sess({ id: "b", headSha: "hB" }),
    ]),
  );
  expect(d).toEqual({ kind: "merge", sessionId: "b", prNumber: 7, headSha: "hB" });
});

// ── Defect A: the CI-green deadlock ─────────────────────────────────────────────

test("A: dirty + checks:none (no CI ever ran) → rebase, not a hold", () => {
  // GitHub can't build refs/pull/N/merge for a conflicting PR, so no workflow runs and checks
  // stays "none" forever. Requiring green CI here is a guaranteed deadlock.
  const d = computeMerge(
    state([sess({ checks: "none", noCi: false, mergeable: false, mergeStateStatus: "dirty" })]),
  );
  expect(d).toEqual({ kind: "rebase", sessionId: "s1", headSha: "h1", conflict: true });
});

test("A: mergeable:false + unknown + checks:none → still a hold (transient absorbed)", () => {
  const d = computeMerge(
    state([sess({ checks: "none", noCi: false, mergeable: false, mergeStateStatus: "unknown" })]),
  );
  expect(d.kind).toBe("hold");
});

test("A: dirty with mergeable:null still triggers (the trigger term)", () => {
  const d = computeMerge(state([sess({ mergeable: null, mergeStateStatus: "dirty" })]));
  expect(d).toEqual({ kind: "rebase", sessionId: "s1", headSha: "h1", conflict: true });
});

// ── rebase as soon as behind: no waiting on CI or the critic ───────────────────

test("behind + checks:pending → rebase (don't wait for CI on a stale base)", () => {
  expect(computeMerge(state([sess({ behind: true, checks: "pending" })])).kind).toBe("rebase");
});

test("behind + checks:failure → rebase", () => {
  expect(computeMerge(state([sess({ behind: true, checks: "failure" })])).kind).toBe("rebase");
});

test("critic on: behind with no verdict yet → rebase", () => {
  const d = computeMerge(
    state([sess({ behind: true, checks: "pending" })], { criticEnabled: true }),
  );
  expect(d.kind).toBe("rebase");
});

test("behind with current-head findings → hold (fix first, then rebase)", () => {
  const d = computeMerge(
    state(
      [sess({ behind: true, reviewDecision: "commented", reviewHeadSha: "h1", findings: ["x"] })],
      { criticEnabled: true },
    ),
  );
  expect(d.kind).toBe("hold");
});

test("behind with current-head changes_requested → hold", () => {
  const d = computeMerge(
    state([sess({ behind: true, reviewDecision: "changes_requested", reviewHeadSha: "h1" })]),
  );
  expect(d.kind).toBe("hold");
});

test("behind with a clean current-head verdict + green → rebase (regression)", () => {
  const d = computeMerge(
    state([sess({ behind: true, reviewDecision: "commented", reviewHeadSha: "h1" })], {
      criticEnabled: true,
    }),
  );
  expect(d.kind).toBe("rebase");
});

test("behind but the agent is busy → hold (never steer a rebase mid-work)", () => {
  const d = computeMerge(state([sess({ behind: true, checks: "pending", busy: true })]));
  expect(d).toEqual({ kind: "hold", reason: { code: "idle" } });
});

// ── Defect D: the expiring dedup makes rebaseCap reachable ──────────────────────

test("D: conflicting head already steered → held inside the dedup TTL", () => {
  const d = computeMerge(
    state(
      [
        sess({
          mergeable: false,
          mergeStateStatus: "dirty",
          headSha: "h1",
          rebaseSteeredHead: "h1",
          rebaseSteeredAt: 0,
        }),
      ],
      { now: REBASE_DEDUP_TTL_MS - 1 },
    ),
  );
  expect(d).toEqual({ kind: "hold", reason: { code: "idle" } });
});

test("D: same unchanged conflicting head re-steers once the dedup TTL expires", () => {
  const d = computeMerge(
    state(
      [
        sess({
          mergeable: false,
          mergeStateStatus: "dirty",
          headSha: "h1",
          rebaseSteeredHead: "h1",
          rebaseSteeredAt: 0,
        }),
      ],
      { now: REBASE_DEDUP_TTL_MS },
    ),
  );
  expect(d).toEqual({ kind: "rebase", sessionId: "s1", headSha: "h1", conflict: true });
});

test("D: a behind-only head keeps the PERMANENT dedup (unchanged behaviour)", () => {
  const d = computeMerge(
    state([sess({ behind: true, headSha: "h1", rebaseSteeredHead: "h1", rebaseSteeredAt: 0 })], {
      now: REBASE_DEDUP_TTL_MS * 100,
    }),
  );
  expect(d).toEqual({ kind: "hold", reason: { code: "idle" } });
});

test("D: rebaseSteeredAt null on a conflicting head reads as expired (fails open)", () => {
  const d = computeMerge(
    state([
      sess({
        mergeable: false,
        mergeStateStatus: "dirty",
        headSha: "h1",
        rebaseSteeredHead: "h1",
        rebaseSteeredAt: null,
      }),
    ]),
  );
  expect(d.kind).toBe("rebase");
});

test("D: conflicting head marches to rebase_cap across successive expiries", () => {
  const mk = (count: number, now: number) =>
    computeMerge(
      state(
        [
          sess({
            mergeable: false,
            mergeStateStatus: "dirty",
            headSha: "h1",
            rebaseSteeredHead: "h1",
            rebaseSteeredAt: 0,
            rebaseCount: count,
          }),
        ],
        { now },
      ),
    );
  // Under the cap, once the window expires → another rebase.
  expect(mk(4, REBASE_DEDUP_TTL_MS).kind).toBe("rebase");
  // At the cap → the hand-back hold, rather than wedging silently below it.
  expect(mk(5, REBASE_DEDUP_TTL_MS)).toEqual({
    kind: "hold",
    reason: { code: "rebase_cap", detail: "TASK-01", sessionId: "s1" },
  });
});

test("H1: a BUSY session is never re-steered mid conflict-resolution", () => {
  const d = computeMerge(
    state([sess({ mergeable: false, mergeStateStatus: "dirty", busy: true })]),
  );
  expect(d).toEqual({ kind: "hold", reason: { code: "idle" } });
});

test("no head-of-line block: a capped conflicting session does not starve a behind sibling", () => {
  const d = computeMerge(
    state([
      sess({
        id: "capped",
        mergeable: false,
        mergeStateStatus: "dirty",
        rebaseCount: 5,
        headSha: "hC",
      }),
      sess({ id: "behind", behind: true, headSha: "hB" }),
    ]),
  );
  expect(d).toEqual({ kind: "rebase", sessionId: "behind", headSha: "hB", conflict: false });
});

test("B: a conflicting DRAFT is rebased by the train (no isDraft gate in rebaseEligible)", () => {
  const d = computeMerge(
    state([sess({ isDraft: true, mergeable: null, mergeStateStatus: "dirty" })]),
  );
  expect(d).toEqual({ kind: "rebase", sessionId: "s1", headSha: "h1", conflict: true });
});

test("Gitea (no mergeStateStatus) gets no CI waiver — checks:none stays a hold", () => {
  expect(computeMerge(state([sess({ checks: "none", noCi: false, mergeable: false })])).kind).toBe(
    "hold",
  );
});

test("a behind session whose HEAD was recorded is skipped by the STALE scan (the wedge to avoid)", () => {
  // Documents why the failure arms must not record the head: with it recorded, the behind dedup
  // is permanent, so the stale scan never re-steers — the session falls through to an idle hold,
  // silently stuck, for as long as it stays under the cap.
  const d = computeMerge(
    state([sess({ behind: true, rebaseCount: 1, headSha: "h1", rebaseSteeredHead: "h1" })]),
  );
  expect(d).toEqual({ kind: "hold", reason: { code: "idle" } });
});

test("capped scan is availability-free: a dedup-suppressed session still reports rebase_cap", () => {
  // The capped scan asks only "is this PR eligible AND out of budget?", never "is now the moment
  // to steer?" — an exhausted budget is already true and does not become truer by waiting. Gating
  // it on availability would report `idle` while the cap sat unannounced (and no train-error
  // signal / merge_attention push) until the dedup released.
  //
  // behind: permanent dedup → without this, never announced at all.
  expect(
    computeMerge(
      state([sess({ behind: true, rebaseCount: 5, headSha: "h1", rebaseSteeredHead: "h1" })]),
    ),
  ).toEqual({ kind: "hold", reason: { code: "rebase_cap", detail: "TASK-01", sessionId: "s1" } });

  // conflicting: dedup fresh (steered at `now`) → without this, suppressed for a full TTL.
  expect(
    computeMerge(
      state(
        [
          sess({
            mergeable: false,
            mergeStateStatus: "dirty",
            rebaseCount: 5,
            headSha: "h1",
            rebaseSteeredHead: "h1",
            rebaseSteeredAt: 1_000,
          }),
        ],
        { now: 1_000 },
      ),
    ),
  ).toEqual({ kind: "hold", reason: { code: "rebase_cap", detail: "TASK-01", sessionId: "s1" } });

  // conflicting + BUSY: rebaseAvailable's busy gate would have hidden the cap indefinitely.
  expect(
    computeMerge(
      state([sess({ mergeable: false, mergeStateStatus: "dirty", rebaseCount: 5, busy: true })]),
    ),
  ).toEqual({ kind: "hold", reason: { code: "rebase_cap", detail: "TASK-01", sessionId: "s1" } });
});

// ── #2059: stacked PRs are held, never landed by the train ───────────────────

test("stacked: an otherwise-ready PR holds instead of merging", () => {
  expect(computeMerge(state([sess({ stacked: true })]))).toEqual({
    kind: "hold",
    reason: { code: "stacked", detail: "TASK-01", sessionId: "s1" },
  });
  // Control: the identical view without the stack DOES merge — so the hold is the stack's doing.
  expect(computeMerge(state([sess()]))).toEqual({
    kind: "merge",
    sessionId: "s1",
    prNumber: 7,
    headSha: "h1",
  });
});

test("stacked: outranks the manual-steps hold (stacking is the terminal blocker)", () => {
  expect(
    computeMerge(
      state([sess({ stacked: true, manualSteps: [{ text: "rotate the key" } as never] })]),
    ),
  ).toEqual({ kind: "hold", reason: { code: "stacked", detail: "TASK-01", sessionId: "s1" } });
});

test("stacked: never offered for a rebase — a stack layer restacks, it does not rebase", () => {
  // Controls: without the stack, each of these yields a rebase / rebase_cap.
  expect(computeMerge(state([sess({ behind: true })])).kind).toBe("rebase");
  expect(computeMerge(state([sess({ behind: true, rebaseCount: 5 })]))).toEqual({
    kind: "hold",
    reason: { code: "rebase_cap", detail: "TASK-01", sessionId: "s1" },
  });
  // With it, neither fires. They report idle rather than a `stacked` hold because a behind PR is
  // not "otherwise ready to land" — the hold is reserved for a PR whose ONLY blocker is the stack.
  expect(computeMerge(state([sess({ stacked: true, behind: true })]))).toEqual({
    kind: "hold",
    reason: { code: "idle" },
  });
  expect(computeMerge(state([sess({ stacked: true, behind: true, rebaseCount: 5 })]))).toEqual({
    kind: "hold",
    reason: { code: "idle" },
  });
  // Likewise a stacked PR that is not open at all: no spurious stacked hold.
  expect(computeMerge(state([sess({ stacked: true, state: "closed" })]))).toEqual({
    kind: "hold",
    reason: { code: "idle" },
  });
});

test("stacked: a stacked PR does not starve a mergeable sibling", () => {
  expect(
    computeMerge(state([sess({ stacked: true }), sess({ id: "s2", desig: "TASK-02", number: 8 })])),
  ).toEqual({ kind: "merge", sessionId: "s2", prNumber: 8, headSha: "h1" });
});

// ── Incremental epic child touching migrations: held, never landed by the train ─────────────

test("migrations: an otherwise-ready PR holds instead of merging", () => {
  expect(computeMerge(state([sess({ migrations: true })]))).toEqual({
    kind: "hold",
    reason: { code: "migrations", detail: "TASK-01", sessionId: "s1" },
  });
});

test("migrations: stacked outranks it; it outranks the manual-steps hold", () => {
  const step = { id: "ms1", text: "set env", postMerge: false };
  expect(computeMerge(state([sess({ migrations: true, stacked: true })]))).toEqual({
    kind: "hold",
    reason: { code: "stacked", detail: "TASK-01", sessionId: "s1" },
  });
  expect(computeMerge(state([sess({ migrations: true, manualSteps: [step] })]))).toEqual({
    kind: "hold",
    reason: { code: "migrations", detail: "TASK-01", sessionId: "s1" },
  });
});

test("migrations: still rebased when behind (kept current, just never merged)", () => {
  expect(computeMerge(state([sess({ migrations: true, behind: true })]))).toEqual({
    kind: "rebase",
    sessionId: "s1",
    headSha: "h1",
    conflict: false,
  });
});

test("migrations: does not starve a mergeable sibling", () => {
  expect(
    computeMerge(
      state([sess({ migrations: true }), sess({ id: "s2", desig: "TASK-02", number: 8 })]),
    ),
  ).toEqual({ kind: "merge", sessionId: "s2", prNumber: 8, headSha: "h1" });
});

test("mergeWaitReason: migrations on an otherwise-ready PR; red gate first", () => {
  const s = sess({ migrations: true });
  expect(mergeWaitReason(s, state([s]))).toBe("migrations");
  const red = sess({ migrations: true, checks: "pending" });
  expect(mergeWaitReason(red, state([red]))).toBe("checks_pending");
  const behind = sess({ migrations: true, behind: true });
  expect(mergeWaitReason(behind, state([behind]))).toBe("behind");
});

// ── #4587: protected-path hold — any train PR, cleared only by a sign-off on the current head ──

const prot = (o: Partial<MergeSessionView> = {}) =>
  sess({ protectedFiles: [".github/ci.yml"], ...o });
const heldProt = {
  kind: "hold",
  reason: { code: "protected_paths", detail: "TASK-01", sessionId: "s1" },
} as const;

test("protected_paths: a PR touching a protected path holds instead of merging", () => {
  expect(computeMerge(state([prot()]))).toEqual(heldProt);
  const s = prot();
  expect(mergeWaitReason(s, state([s]))).toBe("protected_paths");
});

test("protected_paths: sign-off on the current head clears it", () => {
  expect(computeMerge(state([prot({ protectedSignoffHead: "h1" })]))).toEqual({
    kind: "merge",
    sessionId: "s1",
    prNumber: 7,
    headSha: "h1",
  });
  const s = prot({ protectedSignoffHead: "h1" });
  expect(mergeWaitReason(s, state([s]))).toBeNull();
});

test("protected_paths: a sign-off on an older head does not carry to a new one", () => {
  expect(computeMerge(state([prot({ headSha: "h2", protectedSignoffHead: "h1" })]))).toEqual(
    heldProt,
  );
  // a new head that no longer touches protected paths merges without a sign-off
  expect(computeMerge(state([sess({ headSha: "h2", protectedSignoffHead: "h1" })]))).toEqual({
    kind: "merge",
    sessionId: "s1",
    prNumber: 7,
    headSha: "h2",
  });
});

test("protected_paths: unknown detection holds (fail closed); null head never clears", () => {
  expect(computeMerge(state([sess({ protectedUnknown: true })]))).toEqual(heldProt);
  expect(
    computeMerge(state([sess({ protectedUnknown: true, protectedSignoffHead: "h1" })])),
  ).toEqual(expect.objectContaining({ kind: "merge" }));
  const nullHead = prot({ headSha: null, protectedSignoffHead: null });
  expect(computeMerge(state([nullHead])).kind).not.toBe("merge");
});

test("protected_paths: still rebased when behind; red gate reported first", () => {
  expect(computeMerge(state([prot({ behind: true })]))).toEqual({
    kind: "rebase",
    sessionId: "s1",
    headSha: "h1",
    conflict: false,
  });
  const red = prot({ checks: "pending" });
  expect(mergeWaitReason(red, state([red]))).toBe("checks_pending");
});

test("protected_paths: migrations outranks it; it outranks manual steps; sibling still merges", () => {
  const step = { id: "ms1", text: "set env", postMerge: false };
  expect(computeMerge(state([prot({ migrations: true })]))).toEqual({
    kind: "hold",
    reason: { code: "migrations", detail: "TASK-01", sessionId: "s1" },
  });
  expect(computeMerge(state([prot({ manualSteps: [step] })]))).toEqual(heldProt);
  expect(computeMerge(state([prot(), sess({ id: "s2", desig: "TASK-02", number: 8 })]))).toEqual({
    kind: "merge",
    sessionId: "s2",
    prNumber: 8,
    headSha: "h1",
  });
});

// ── Stale verdict under conflict: a verdict on an older head counts as no verdict ────────────
// A conflicting PR gets no CI, so the critic can never re-review it; a verdict on a superseded
// head would otherwise block the train's rebase forever.

const dirty = (o: Partial<MergeSessionView> = {}) =>
  sess({ checks: "none", mergeable: false, mergeStateStatus: "dirty", ...o });

test("conflict + stale changes_requested → rebase", () => {
  const d = computeMerge(
    state([dirty({ reviewDecision: "changes_requested", reviewHeadSha: "OLD", findings: ["x"] })], {
      criticEnabled: true,
    }),
  );
  expect(d).toEqual({ kind: "rebase", sessionId: "s1", headSha: "h1", conflict: true });
});

test("conflict + stale error → rebase", () => {
  const d = computeMerge(
    state([dirty({ reviewDecision: "error", reviewHeadSha: "OLD" })], { criticEnabled: true }),
  );
  expect(d.kind).toBe("rebase");
});

test("conflict + stale commented → rebase", () => {
  const d = computeMerge(
    state([dirty({ reviewDecision: "commented", reviewHeadSha: "OLD" })], { criticEnabled: true }),
  );
  expect(d.kind).toBe("rebase");
});

test("conflict + current-head changes_requested → no rebase", () => {
  const d = computeMerge(
    state([dirty({ reviewDecision: "changes_requested", reviewHeadSha: "h1" })], {
      criticEnabled: true,
    }),
  );
  expect(d.kind).not.toBe("rebase");
});

test("behind with a current-head SPAWN-ABORTED error → rebase (the held critic can't retry it)", () => {
  const d = computeMerge(
    state(
      [
        sess({
          behind: true,
          reviewDecision: "error",
          reviewHeadSha: "h1",
          reviewSpawnAborted: true,
        }),
      ],
      { criticEnabled: true },
    ),
  );
  expect(d.kind).toBe("rebase");
});

test("behind with a current-head REAL error verdict → hold", () => {
  const d = computeMerge(
    state([sess({ behind: true, reviewDecision: "error", reviewHeadSha: "h1" })], {
      criticEnabled: true,
    }),
  );
  expect(d.kind).toBe("hold");
});

// ── mergeWaitReason (#TASK-1368): the per-PR "why isn't the train landing this?" ──────────────

const critic = { criticEnabled: true } as const;
const wait = (o: Partial<MergeSessionView>, st: Partial<MergeRepoState> = critic) =>
  mergeWaitReason(sess(o), state([], st));

test("mergeWaitReason: ready PR (critic clean for head) → null", () => {
  expect(wait({ reviewDecision: "commented", reviewHeadSha: "h1" })).toBeNull();
  expect(wait({}, { criticEnabled: false })).toBeNull();
});

test("mergeWaitReason: no open PR → null (nothing to wait for)", () => {
  expect(wait({ state: "merged" })).toBeNull();
  expect(wait({ number: null })).toBeNull();
});

test("mergeWaitReason: critic on, no verdict / verdict for an older head → critic_pending", () => {
  expect(wait({ reviewDecision: null })).toBe("critic_pending");
  expect(wait({ reviewDecision: "commented", reviewHeadSha: "h0" })).toBe("critic_pending");
});

test("mergeWaitReason: stale error / changes_requested still reads as critic_pending", () => {
  expect(wait({ reviewDecision: "error", reviewHeadSha: "h0" })).toBe("critic_pending");
  expect(wait({ reviewDecision: "changes_requested", reviewHeadSha: "h0" })).toBe("critic_pending");
});

test("mergeWaitReason: current-head error / changes_requested", () => {
  expect(wait({ reviewDecision: "error", reviewHeadSha: "h1" })).toBe("critic_error");
  expect(wait({ reviewDecision: "changes_requested", reviewHeadSha: "h1" })).toBe(
    "changes_requested",
  );
  // critic off: a leftover verdict still blocks, and is reported as such
  expect(wait({ reviewDecision: "error" }, { criticEnabled: false })).toBe("critic_error");
});

test("mergeWaitReason: CI pending vs failed", () => {
  expect(wait({ checks: "pending" })).toBe("checks_pending");
  expect(wait({ checks: "none" })).toBe("checks_pending");
  expect(wait({ checks: "failure" })).toBe("checks_failed");
});

test("mergeWaitReason: definite conflict outranks red CI", () => {
  expect(wait({ checks: "none", mergeable: false, mergeStateStatus: "dirty" })).toBe("conflict");
});

test("mergeWaitReason: forge still computing → not_mergeable", () => {
  expect(wait({ mergeable: null })).toBe("not_mergeable");
});

test("mergeWaitReason: branch protection blocking a green PR → protection_blocked", () => {
  expect(wait({ mergeStateStatus: "blocked" })).toBe("protection_blocked");
  // red CI is reported as CI, not as protection
  expect(wait({ mergeStateStatus: "blocked", checks: "pending" })).toBe("checks_pending");
});

test("mergeWaitReason: Claude Approvals pending/failing → approval_pending (#4145)", () => {
  const clean = { reviewDecision: "commented" as const, reviewHeadSha: "h1" };
  expect(wait({ ...clean, claudeApprovals: "pending" })).toBe("approval_pending");
  expect(wait({ ...clean, claudeApprovals: "failure" })).toBe("approval_pending");
  // it names the blocker a required Approvals check causes, over generic protection
  expect(wait({ ...clean, claudeApprovals: "failure", mergeStateStatus: "blocked" })).toBe(
    "approval_pending",
  );
  // cleared / neutral (observe mode) / absent → no hold
  expect(wait({ ...clean, claudeApprovals: "success" })).toBeNull();
  expect(wait({ ...clean, claudeApprovals: "none" })).toBeNull();
  expect(wait(clean)).toBeNull();
  // real CI and conflicts still read first
  expect(wait({ claudeApprovals: "failure", checks: "failure" })).toBe("checks_failed");
  const dirty = { mergeable: false, mergeStateStatus: "dirty" as const, checks: "none" as const };
  expect(wait({ ...dirty, claudeApprovals: "failure" })).toBe("conflict");
});

test("computeMerge: never merges while Claude Approvals holds", () => {
  const s = sess({ claudeApprovals: "pending" });
  expect(computeMerge(state([s])).kind).not.toBe("merge");
  expect(computeMerge(state([sess({ claudeApprovals: "success" })])).kind).toBe("merge");
});

// ── #4147: Claude Code Review stands in for the critic ──────────────────────────────────────

test("mergeWaitReason: Code Review gate replaces the critic verdict (#4147)", () => {
  // pending / failure hold under their own codes, with no critic verdict in sight
  expect(wait({ codeReviewGate: "pending" })).toBe("code_review_pending");
  expect(wait({ codeReviewGate: "failure" })).toBe("code_review_failed");
  // success / neutral clear it — no critic verdict needed
  expect(wait({ codeReviewGate: "success" })).toBeNull();
  expect(wait({ codeReviewGate: "none" })).toBeNull();
  // older-head verdicts and error are ignored: no critic re-runs to refresh them
  expect(wait({ codeReviewGate: "success", reviewDecision: "changes_requested" })).toBeNull();
  expect(
    wait({ codeReviewGate: "success", reviewDecision: "changes_requested", reviewHeadSha: "h0" }),
  ).toBeNull();
  expect(wait({ codeReviewGate: "success", reviewDecision: "error", reviewHeadSha: "h1" })).toBe(
    null,
  );
  // a current-head changes_requested still blocks
  expect(
    wait({ codeReviewGate: "success", reviewDecision: "changes_requested", reviewHeadSha: "h1" }),
  ).toBe("changes_requested");
  // CI still reads first
  expect(wait({ codeReviewGate: "pending", checks: "failure" })).toBe("checks_failed");
});

test("computeMerge: Code Review gate — merges on success, holds on pending/failure (#4147)", () => {
  const on = { criticEnabled: true };
  expect(computeMerge(state([sess({ codeReviewGate: "success" })], on)).kind).toBe("merge");
  expect(computeMerge(state([sess({ codeReviewGate: "none" })], on)).kind).toBe("merge");
  expect(computeMerge(state([sess({ codeReviewGate: "pending" })], on)).kind).toBe("hold");
  expect(computeMerge(state([sess({ codeReviewGate: "failure" })], on)).kind).toBe("hold");
  // no gate → today's critic gate (no verdict holds)
  expect(computeMerge(state([sess()], on)).kind).toBe("hold");
});

test("computeMerge: Code Review gate never gates a rebase; current-head findings do (#4147)", () => {
  const on = { criticEnabled: true };
  const behind = (o: Partial<MergeSessionView>) =>
    sess({ behind: true, codeReviewGate: "pending", ...o });
  expect(computeMerge(state([behind({})], on)).kind).toBe("rebase");
  const stale = behind({ reviewDecision: "commented", reviewHeadSha: "h0", findings: ["x"] });
  expect(computeMerge(state([stale], on)).kind).toBe("rebase");
  const errored = behind({ reviewDecision: "error", reviewHeadSha: "h1" });
  expect(computeMerge(state([errored], on)).kind).toBe("rebase");
  const findings = behind({ reviewDecision: "commented", reviewHeadSha: "h1", findings: ["x"] });
  expect(computeMerge(state([findings], on)).kind).not.toBe("rebase");
  expect(mergeWaitReason(findings, state([], on))).toBe("changes_requested");
});

test("computeMerge: never rebases while PR Steward owns the PR (#4146)", () => {
  // conflict and behind both rebase without the defer…
  expect(computeMerge(state([dirty()])).kind).toBe("rebase");
  expect(computeMerge(state([sess({ behind: true })])).kind).toBe("rebase");
  // …and with it the train neither rebases nor reports an exhausted budget
  expect(computeMerge(state([dirty({ stewardDefers: true })])).kind).toBe("hold");
  expect(computeMerge(state([sess({ behind: true, stewardDefers: true })])).kind).toBe("hold");
  expect(computeMerge(state([dirty({ stewardDefers: true, rebaseCount: 9 })]))).not.toMatchObject({
    reason: { code: "rebase_cap" },
  });
  // a green, mergeable, current PR still merges
  expect(computeMerge(state([sess({ stewardDefers: true })])).kind).toBe("merge");
});

test("mergeWaitReason: Steward-owned conflict / red CI → steward_watching, behind-only → steward_behind (#4146)", () => {
  const clean = { reviewDecision: "commented" as const, reviewHeadSha: "h1", stewardDefers: true };
  const conflict = {
    mergeable: false,
    mergeStateStatus: "dirty" as const,
    checks: "none" as const,
  };
  expect(wait({ ...clean, ...conflict })).toBe("steward_watching");
  // behind-only: neither Shepherd nor Steward rebases it → the operator's move
  expect(wait({ ...clean, behind: true })).toBe("steward_behind");
  expect(wait({ ...clean, behind: true, checks: "failure" })).toBe("steward_watching");
  expect(wait({ ...clean, checks: "failure" })).toBe("steward_watching");
  expect(wait({ ...clean, mergeable: false })).toBe("steward_watching");
  // gates Steward does not own read as before
  expect(wait({ ...clean, checks: "pending" })).toBe("checks_pending");
  expect(wait({ ...clean, claudeApprovals: "pending" })).toBe("approval_pending");
  expect(wait(clean)).toBeNull();
  // without the defer: unchanged
  expect(wait({ ...clean, stewardDefers: false, checks: "failure" })).toBe("checks_failed");
  expect(wait({ ...clean, stewardDefers: false, ...conflict })).toBe("conflict");
});

test("mergeWaitReason: behind base", () => {
  expect(wait({ behind: true })).toBe("behind");
  expect(wait({ behind: null })).toBe("behind");
});

test("mergeWaitReason: a verdict that blocks the rebase is reported instead of behind/conflict", () => {
  // The train never rebases these (rebaseVerdictAllows), and autopilot leaves full-auto rebases
  // to the train — so "behind" would claim Shepherd steers a rebase that never comes.
  expect(wait({ behind: true, reviewDecision: "error", reviewHeadSha: "h1" })).toBe("critic_error");
  expect(wait({ behind: true, reviewDecision: "changes_requested", reviewHeadSha: "h1" })).toBe(
    "changes_requested",
  );
  const dirty = { mergeable: false, mergeStateStatus: "dirty" as const, checks: "none" as const };
  expect(wait({ ...dirty, reviewDecision: "error", reviewHeadSha: "h1" })).toBe("critic_error");
  // critic off: a leftover current-head verdict still blocks the rebase
  expect(
    wait({ behind: true, reviewDecision: "error", reviewHeadSha: "h1" }, { criticEnabled: false }),
  ).toBe("critic_error");
  // findings on the current head: fix first, then rebase (#2722)
  expect(
    wait({ behind: true, reviewDecision: "commented", reviewHeadSha: "h1", findings: ["x"] }),
  ).toBe("changes_requested");
  // off the urgent path a re-review still due for the new head holds the rebase back too
  expect(wait({ mergeable: false, reviewDecision: "commented", reviewHeadSha: "h0" })).toBe(
    "critic_pending",
  );
});

test("mergeWaitReason: a stacked or unsigned-draft PR is never rebased, so that is reported", () => {
  const dirty = { mergeable: false, mergeStateStatus: "dirty" as const, checks: "none" as const };
  // a stack layer is restacked, never rebased onto the default branch
  expect(wait({ behind: true, stacked: true })).toBe("stacked");
  expect(wait({ ...dirty, stacked: true })).toBe("stacked");
  // draft mode: an unsigned PR is left alone — the sign-off is what is missing
  expect(wait({ behind: true }, { criticEnabled: false, draftMode: true })).toBe("signoff");
  expect(wait({ ...dirty }, { criticEnabled: false, draftMode: true })).toBe("signoff");
});

test("mergeWaitReason: a behind PR is rebased first, whatever CI or an old verdict says", () => {
  // #2722: behind waives the CI gate, so the rebase — not CI — is what the train waits on
  expect(wait({ behind: true, checks: "pending" })).toBe("behind");
  expect(wait({ behind: true, checks: "failure" })).toBe("behind");
  // a verdict on an older head can't refresh while behind, so it doesn't block the rebase
  expect(wait({ behind: true, reviewDecision: "error", reviewHeadSha: "h0" })).toBe("behind");
  expect(wait({ behind: true, reviewDecision: "commented", reviewHeadSha: "h0" })).toBe("behind");
  // a spawn-aborted critic is no verdict on an urgent PR
  expect(
    wait({ behind: true, reviewDecision: "error", reviewHeadSha: "h1", reviewSpawnAborted: true }),
  ).toBe("behind");
  // backoff still outranks everything
  expect(wait({ behind: true, mergeBlocked: true })).toBe("merge_backoff");
});

test("mergeWaitReason: behind/conflict stay when the train will rebase", () => {
  expect(wait({ behind: true })).toBe("behind");
  expect(wait({ behind: true, reviewDecision: "commented", reviewHeadSha: "h1" })).toBe("behind");
  // under a definite conflict a stale verdict counts as none — the train rebases anyway
  const dirty = { mergeable: false, mergeStateStatus: "dirty" as const, checks: "none" as const };
  expect(wait({ ...dirty, reviewDecision: "changes_requested", reviewHeadSha: "h0" })).toBe(
    "conflict",
  );
});

test("mergeWaitReason: rebase budget exhausted → rebase_cap, ahead of behind", () => {
  expect(wait({ behind: true, rebaseCount: 5 }, { criticEnabled: false, rebaseCap: 5 })).toBe(
    "rebase_cap",
  );
});

test("mergeWaitReason: merge backoff outranks everything", () => {
  expect(wait({ mergeBlocked: true, checks: "failure" })).toBe("merge_backoff");
});

test("mergeWaitReason: draft mode without sign-off → signoff", () => {
  expect(wait({}, { criticEnabled: false, draftMode: true })).toBe("signoff");
});

test("mergeWaitReason: otherwise-ready holds — stacked before manual steps", () => {
  const ready = { reviewDecision: "commented", reviewHeadSha: "h1" } as const;
  const step = { id: "ms1", text: "set env", postMerge: false };
  expect(wait({ ...ready, stacked: true, manualSteps: [step] })).toBe("stacked");
  expect(wait({ ...ready, manualSteps: [step] })).toBe("manual_steps");
  expect(wait({ ...ready, manualSteps: [step], manualStepsAckedAt: 1 })).toBeNull();
  // a red PR that merely declares steps reports the red gate, not the steps
  expect(wait({ checks: "pending", manualSteps: [step] })).toBe("checks_pending");
});

test("mergeWaitReason agrees with computeMerge: null for a ready PR ⇔ it merges", () => {
  const cases: Partial<MergeSessionView>[] = [
    {},
    { reviewDecision: "commented", reviewHeadSha: "h1" },
    { reviewDecision: "commented", reviewHeadSha: "h0" },
    { checks: "pending" },
    { behind: true },
    { mergeStateStatus: "blocked" },
    { mergeBlocked: true },
    { reviewDecision: "error", reviewHeadSha: "h1" },
  ];
  for (const c of cases) {
    for (const criticEnabled of [true, false]) {
      const st = state([sess(c)], { criticEnabled });
      const merges = computeMerge(st).kind === "merge";
      expect(mergeWaitReason(sess(c), st) === null).toBe(merges);
    }
  }
});

test("#3223: a queued PR is never merged again — the next ready sibling is", () => {
  const d = computeMerge(state([sess({ queued: true }), sess({ id: "s2", number: 8 })]));
  expect(d).toEqual({ kind: "merge", sessionId: "s2", prNumber: 8, headSha: "h1" });
});

test("#3223: a queued PR is never rebased, even when conflicting or behind", () => {
  const q = sess({ queued: true, behind: true, mergeable: false, mergeStateStatus: "dirty" });
  expect(computeMerge(state([q]))).toEqual({ kind: "hold", reason: { code: "idle" } });
  expect(mergeWaitReason(q, state([q]))).toBe("queued");
});

test("#3223: a queued PR at the rebase cap still reads as queued", () => {
  const q = sess({ queued: true, behind: true, rebaseCount: 5 });
  expect(mergeWaitReason(q, state([q]))).toBe("queued");
});

test("#3223: a merged PR with a stale queued flag waits on nothing", () => {
  const q = sess({ queued: true, state: "merged" });
  expect(mergeWaitReason(q, state([q]))).toBeNull();
});

test("mergeWaitReason: blocked by the critic's own review → the critic's code, not protection", () => {
  const blocked = { mergeStateStatus: "blocked" as const, criticBlock: true };
  const changes = { reviewDecision: "changes_requested" as const };
  expect(wait({ ...blocked, ...changes, reviewHeadSha: "h1" })).toBe("changes_requested");
  expect(wait({ ...blocked, ...changes, reviewHeadSha: "h0" })).toBe("critic_pending");
  // Clean yet still blocked: the dismissal didn't work, so the operator has to see it.
  expect(wait({ ...blocked, reviewDecision: "commented", reviewHeadSha: "h1" })).toBe(
    "protection_blocked",
  );
  expect(
    wait({ mergeStateStatus: "blocked", ...changes, reviewHeadSha: "h1", criticBlock: false }),
  ).toBe("protection_blocked");
});
