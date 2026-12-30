import { test, expect } from "vitest";
import {
  railOrder as railOrderRaw,
  railLocationsOf,
  cycleId,
  nextBelow,
  nthId,
  nextNeedsYou,
  altComboKey,
  jumpDigitIndex,
  isPinChord,
  isSettingsChord,
  settingsChordHint,
  isPtySuppressedChord,
  isAssistantChord,
  assistantChordHint,
} from "./herd-keynav";
import { GROUP_KEY_BY_STAGE, type HerdFilter } from "./herd-partition";
import type { Session, GitState, Epic, EpicChild, SessionStatus } from "#lib/types.js";

function session(
  id: string,
  readyToMerge = false,
  status: SessionStatus = "running",
  issueNumber: number | null = null,
  repoPath = "/r",
): Session {
  return {
    id,
    desig: "TASK-01",
    name: "n",
    prompt: "p",
    repoPath,
    baseBranch: "main",
    branch: "b",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "a",
    claudeSessionId: "c",
    model: null,
    status,
    readyToMerge,
    mergingSince: null,
    mergingTrainId: null,
    mergeTrainPrs: null,
    autopilotEnabled: null,
    autopilotStepCount: 0,
    autopilotPaused: false,
    autopilotComplete: false,
    autopilotQuestion: null,
    planGateEnabled: null,
    planPhase: null,
    autoMergeEnabled: null,
    autoMergeRebaseCount: 0,
    auto: false,
    sandboxApplied: null,
    sandboxDegraded: false,
    egressApplied: false,
    egressDegraded: false,
    research: false,
    epicAuthoring: false,
    issueNumber,
    lastState: "working",
    createdAt: 0,
    updatedAt: 0,
    archivedAt: null,
    haltReason: null,
    haltedAt: null,
    manualSteps: [],
    manualStepsAckedAt: null,
    experimentId: null,
    experimentRole: null,
  };
}

function git(state: GitState["state"], checks: GitState["checks"] = "none"): GitState {
  return { kind: "github", state, checks, deployConfigured: false };
}

function child(number: number): EpicChild {
  return {
    number,
    title: `child #${number}`,
    url: `https://x/${number}`,
    order: number,
    body: "",
    blockedBy: [],
    state: "running",
    sessionId: null,
    prNumber: null,
    issueClosed: false,
    claimed: false,
  };
}

function epic(repoPath: string, parentIssueNumber: number, childNumbers: number[]): Epic {
  return {
    repoPath,
    parentIssueNumber,
    parentTitle: `epic #${parentIssueNumber}`,
    source: "native",
    children: childNumbers.map(child),
    warnings: [],
    run: { repoPath, parentIssueNumber, mode: "auto", status: "running" },
  };
}

const epicKey = (repoPath: string, parent: number) => `${repoPath}#${parent}`;
const noReview = () => false;
const noRework = () => false;

function railOrder(
  sessions: Session[],
  git: Record<string, GitState>,
  isReviewing: (id: string) => boolean = noReview,
  now: number = Date.now(),
  filter: HerdFilter = "all",
  workingBlocked: Record<string, boolean> = {},
  epics: Record<string, Epic> = {},
  activeEpicKeys: Set<string> = new Set(),
  collapsedKeys: Set<string> = new Set(),
  isReworkRunning: (session: Session) => boolean = noRework,
  collapsedStageKeys: ReadonlySet<string> = new Set(),
) {
  return railOrderRaw(
    sessions,
    git,
    isReviewing,
    isReworkRunning,
    now,
    filter,
    workingBlocked,
    epics,
    activeEpicKeys,
    collapsedKeys,
    collapsedStageKeys,
  );
}

/** A comparison-experiment member — two of these with the same experimentId form a group. */
function variant(id: string, experimentId: string, issueNumber: number | null = null): Session {
  return {
    ...session(id, false, "running", issueNumber),
    experimentId,
    experimentRole: "variant",
  };
}

test("railOrder flattens the partition in the rail's render order", () => {
  // input order interleaves stages; the rail renders active → reviewing → ciRunning →
  // ready → merging → merged (among others), preserving input order within each
  // group — ready precedes merging precedes merged in the flattened output.
  const merging1 = { ...session("merging1"), mergingSince: Date.now(), mergingTrainId: "t" };
  const list = [
    session("merged1"),
    session("ready1", true),
    session("a"),
    merging1,
    session("ci1"),
    session("b"),
  ];
  const order = railOrder(list, { merged1: git("merged"), ci1: git("open", "pending") });
  expect(order).toEqual(["a", "b", "ci1", "ready1", "merging1", "merged1"]);
});

test("railOrder under the ready filter only walks rows the rail shows", () => {
  // "ready" hides running and in-review sessions — keynav must match, so j/k
  // and 1-9 can never select a session the filtered rail isn't rendering
  const list = [
    session("running1"),
    session("idle1", false, "idle"),
    session("blocked1", false, "blocked"),
    session("reviewed1", false, "done"),
  ];
  const inReview = (id: string) => id === "reviewed1";
  expect(railOrder(list, {}, inReview, 0, "ready")).toEqual(["idle1", "blocked1"]);
  // default "all" keeps everything
  expect(railOrder(list, {}, inReview, 0)).toEqual(["running1", "idle1", "blocked1", "reviewed1"]);
});

test("railOrder under the ready filter skips a session waiting for the check slot", () => {
  const list = [session("slot1", false, "idle"), session("idle1", false, "idle")];
  const args = [
    noReview,
    noRework,
    0,
    "ready",
    {},
    {},
    new Set<string>(),
    new Set<string>(),
  ] as const;
  const order = (waiting: ReadonlySet<string>) =>
    railOrderRaw(list, {}, ...args, new Set(), {}, [], null, waiting);
  expect(order(new Set(["slot1"]))).toEqual(["idle1"]);
  expect(order(new Set())).toEqual(["slot1", "idle1"]);
});

test("railOrder of an empty herd is empty", () => {
  expect(railOrder([], {})).toEqual([]);
});

test("railOrder puts epic-group children first (group order, lifecycle within), then rest by stage", () => {
  // Two active epics in one repo: parent 100 (children 101,102), parent 200 (child 201).
  // groups sort by parentIssueNumber → epic-100 before epic-200.
  const epics = {
    [epicKey("/r", 100)]: epic("/r", 100, [101, 102]),
    [epicKey("/r", 200)]: epic("/r", 200, [201]),
  };
  const active = new Set([epicKey("/r", 100), epicKey("/r", 200)]);

  // epic-100 members: g-active (active), g-merged (merged) → lifecycle puts active before merged
  const gActive = session("g-active", false, "running", 101);
  const gMerged = session("g-merged", false, "idle", 102);
  // epic-200 member
  const gp2 = session("g200", false, "running", 201);
  // rest (non-epic) spanning two stages: active + ready
  const restActive = session("rest-active", false, "running", null);
  const restReady = session("rest-ready", true, "idle", null);

  // deliberately scrambled input order
  const list = [restReady, gMerged, gp2, restActive, gActive];
  const order = railOrder(
    list,
    { "g-merged": git("merged") },
    () => false,
    1000,
    "all",
    {},
    epics,
    active,
  );

  // groups first (100 before 200; within 100, active before merged), then rest by STAGE_ORDER
  expect(order).toEqual(["g-active", "g-merged", "g200", "rest-active", "rest-ready"]);
});

test("railOrder: a collapsed group contributes no ids; other groups and rest still do", () => {
  const epics = {
    [epicKey("/r", 100)]: epic("/r", 100, [101]),
    [epicKey("/r", 200)]: epic("/r", 200, [201]),
  };
  const active = new Set([epicKey("/r", 100), epicKey("/r", 200)]);

  const g100 = session("g100", false, "running", 101);
  const g200 = session("g200", false, "running", 201);
  const rest1 = session("rest1", false, "running", null);

  const collapsed = new Set([epicKey("/r", 100)]); // collapse the first group only

  const order = railOrder(
    [g100, g200, rest1],
    {},
    () => false,
    1000,
    "all",
    {},
    epics,
    active,
    collapsed,
  );

  // g100's child hidden; g200's child + rest still present
  expect(order).toEqual(["g200", "rest1"]);
});

test("railOrder mirrors the template across ≥2 groups + rest over ≥2 stages", () => {
  // groups sort by repo basename then parent: /repo-a#10 before /repo-b#20.
  const epics = {
    [epicKey("/repo-a", 10)]: epic("/repo-a", 10, [1, 2]),
    [epicKey("/repo-b", 20)]: epic("/repo-b", 20, [3]),
  };
  const active = new Set([epicKey("/repo-a", 10), epicKey("/repo-b", 20)]);

  // group A members across two stages (active + ready)
  const aActive = session("a-active", false, "running", 1, "/repo-a");
  const aReady = session("a-ready", true, "idle", 2, "/repo-a");
  // group B member
  const bMember = session("b-member", false, "running", 3, "/repo-b");
  // rest across two stages (ciRunning + merged)
  const restCi = session("rest-ci", false, "running", null, "/repo-c");
  const restMerged = session("rest-merged", false, "idle", null, "/repo-c");

  const list = [restMerged, aReady, bMember, restCi, aActive];
  const order = railOrder(
    list,
    { "rest-ci": git("open", "pending"), "rest-merged": git("merged") },
    () => false,
    1000,
    "all",
    {},
    epics,
    active,
  );

  // groups top in basename/parent order (A then B), each lifecycle-flattened;
  // then rest by STAGE_ORDER (ciRunning before merged)
  expect(order).toEqual(["a-active", "a-ready", "b-member", "rest-ci", "rest-merged"]);
});

test("railOrder places reviewing → rework above CI running → CI failed, before waiting groups", () => {
  const list = [
    session("wait", false, "idle"),
    session("branch", false, "idle"),
    session("needs", false, "idle"),
    session("fail", false, "idle"),
    session("ci"),
    session("rework"),
    session("review"),
    session("active"),
  ];
  const order = railOrder(
    list,
    {
      ci: git("open", "pending"),
      fail: git("open", "failure"),
      wait: { ...git("open", "success"), handoff: "reviewer", handoffWho: "scoop" },
      needs: {
        ...git("open", "success"),
        reviewBlock: { reviewer: "scoop", state: "changes_requested", latestAt: 1 },
      },
      branch: { ...git("open", "success"), mergeStateStatus: "blocked" },
    },
    (id) => id === "review",
    1000,
    "all",
    {},
    {},
    new Set(),
    new Set(),
    (s) => s.id === "rework",
  );

  expect(order).toEqual(["active", "review", "rework", "ci", "fail", "needs", "branch", "wait"]);
});

test("nextBelow follows the live order and wraps at the bottom", () => {
  const live = ["a", "b", "c"];
  expect(nextBelow(live, "a", live)).toBe("b");
  expect(nextBelow(live, "c", live)).toBe("a");
});

test("nextBelow prefers the live position over where the row was when opened", () => {
  expect(nextBelow(["b", "a", "c"], "b", ["a", "b", "c"])).toBe("a");
});

test("nextBelow continues below a row that left the list", () => {
  expect(nextBelow(["a", "c"], "b", ["a", "b", "c"])).toBe("c");
  // the row directly below left too: skip to the next one still listed
  expect(nextBelow(["a", "d"], "b", ["a", "b", "c", "d"])).toBe("d");
});

test("nextBelow wraps to the top when nothing below a departed row is left", () => {
  expect(nextBelow(["a", "b"], "c", ["a", "b", "c"])).toBe("a");
});

test("nextBelow starts at the top for a session that was never listed", () => {
  expect(nextBelow(["a", "b"], "x", ["a", "b"])).toBe("a");
  expect(nextBelow(["a"], "x", [])).toBe("a");
  expect(nextBelow(["a", "b"], "x", ["b", "a"])).toBe("a");
  expect(nextBelow(["a", "b"], null, [])).toBe("a");
});

test("nextBelow has nowhere to go from the only row or an empty list", () => {
  expect(nextBelow(["a"], "a", ["a"])).toBeNull();
  expect(nextBelow([], "a", ["a", "b"])).toBeNull();
});

test("cycleId steps down and up through the order", () => {
  const order = ["a", "b", "c"];
  expect(cycleId(order, "a", 1)).toBe("b");
  expect(cycleId(order, "b", -1)).toBe("a");
});

test("cycleId wraps at both ends", () => {
  const order = ["a", "b", "c"];
  expect(cycleId(order, "c", 1)).toBe("a");
  expect(cycleId(order, "a", -1)).toBe("c");
});

test("cycleId with no/unknown selection lands on first (down) or last (up)", () => {
  const order = ["a", "b", "c"];
  expect(cycleId(order, null, 1)).toBe("a");
  expect(cycleId(order, null, -1)).toBe("c");
  expect(cycleId(order, "gone", 1)).toBe("a");
  expect(cycleId(order, "gone", -1)).toBe("c");
});

test("cycleId on an empty order is null; single entry cycles onto itself", () => {
  expect(cycleId([], "a", 1)).toBeNull();
  expect(cycleId(["only"], "only", 1)).toBe("only");
});

test("nthId picks the 1-based Nth visible session, null out of range", () => {
  const order = ["a", "b", "c"];
  expect(nthId(order, 1)).toBe("a");
  expect(nthId(order, 3)).toBe("c");
  expect(nthId(order, 4)).toBeNull();
  expect(nthId(order, 0)).toBeNull();
  expect(nthId([], 1)).toBeNull();
});

test("nextNeedsYou jumps to the first blocked session when current isn't blocked", () => {
  expect(nextNeedsYou(["x", "y"], "other")).toBe("x");
  expect(nextNeedsYou(["x", "y"], null)).toBe("x");
});

test("nextNeedsYou cycles among blocked sessions, wrapping", () => {
  expect(nextNeedsYou(["x", "y", "z"], "x")).toBe("y");
  expect(nextNeedsYou(["x", "y", "z"], "z")).toBe("x");
});

test("nextNeedsYou is a no-op (null) when none are blocked or only the current one is", () => {
  expect(nextNeedsYou([], "a")).toBeNull();
  expect(nextNeedsYou(["a"], "a")).toBeNull();
});

// collapsed lifecycle stages (desktop group collapse) + experiment mirroring

test("railOrder: a collapsed lifecycle stage contributes no rest ids", () => {
  const list = [session("act"), session("am", false, "idle"), session("rdy", true, "idle")];
  const g = { am: git("open", "success") };
  // sanity: nothing collapsed → all three in stage order
  expect(railOrder(list, g, noReview, 1000)).toEqual(["act", "am", "rdy"]);
  const collapsedStages = new Set([GROUP_KEY_BY_STAGE.awaitingMerge]);
  expect(
    railOrder(
      list,
      g,
      noReview,
      1000,
      "all",
      {},
      {},
      new Set(),
      new Set(),
      noRework,
      collapsedStages,
    ),
  ).toEqual(["act", "rdy"]);
});

test("railOrder: experiment members of a collapsed stage stay reachable (they render in their experiment group)", () => {
  // Two green-idle variants form an experiment group; a plain green-idle rest row shares
  // their awaitingMerge stage. Collapsing that stage must drop ONLY the rest row.
  const v1 = { ...variant("v1", "e1"), status: "idle" as const };
  const v2 = { ...variant("v2", "e1"), status: "idle" as const };
  const rest = session("plain", false, "idle");
  const g = {
    v1: git("open", "success"),
    v2: git("open", "success"),
    plain: git("open", "success"),
  };
  const collapsedStages = new Set([GROUP_KEY_BY_STAGE.awaitingMerge]);
  const order = railOrder(
    [v1, v2, rest],
    g,
    noReview,
    1000,
    "all",
    {},
    {},
    new Set(),
    new Set(),
    noRework,
    collapsedStages,
  );
  expect(order).toEqual(["v1", "v2"]);
});

test("railOrder renders epic groups, then experiment groups, then the lifecycle rest", () => {
  const epics = { [epicKey("/r", 100)]: epic("/r", 100, [101]) };
  const active = new Set([epicKey("/r", 100)]);
  const epicMember = session("g100", false, "running", 101);
  const rest = session("rest1");
  const order = railOrder(
    [rest, variant("v1", "e1"), epicMember, variant("v2", "e1")],
    {},
    noReview,
    1000,
    "all",
    {},
    epics,
    active,
  );
  expect(order).toEqual(["g100", "v1", "v2", "rest1"]);
});

// railLocationsOf — where each session renders (single authority for jump expansion)

test("railLocationsOf classifies epic members, experiment members, and the lifecycle rest", () => {
  const epics = { [epicKey("/r", 100)]: epic("/r", 100, [101, 102]) };
  const active = new Set([epicKey("/r", 100)]);
  const epicMember = session("g100", false, "running", 101);
  // experiment member CARRYING epic metadata (child 102): experiments are pulled out
  // first, so it must classify as experiment — never as the epic it doesn't render in
  const v1 = variant("v1", "e1", 102);
  const v2 = variant("v2", "e1");
  const restReady = session("rest-ready", true, "idle");
  const locs = railLocationsOf(
    [epicMember, v1, v2, restReady],
    {},
    noReview,
    noRework,
    1000,
    epics,
    active,
  );
  expect(locs.get("g100")).toEqual({ kind: "epic", key: epicKey("/r", 100) });
  expect(locs.get("v1")).toEqual({ kind: "experiment" });
  expect(locs.get("v2")).toEqual({ kind: "experiment" });
  expect(locs.get("rest-ready")).toEqual({ kind: "stage", key: GROUP_KEY_BY_STAGE.ready });
  expect(locs.get("not-shown")).toBeUndefined();
});

test("railLocationsOf: a lone surviving variant falls back into the lifecycle rest", () => {
  // <2 visible variants and no comparison → groupSessionsByExperiment leaves it in rest,
  // where it partitions like any session — the locator must mirror that fallback.
  const lone = variant("lone", "e1");
  const locs = railLocationsOf([lone], {}, noReview, noRework, 1000);
  expect(locs.get("lone")).toEqual({ kind: "stage", key: GROUP_KEY_BY_STAGE.active });
});

// Repo layout (#4228) — the rest walks repo sections alphabetically, skipping collapsed ones

function repoRail(sessions: Session[], git: Record<string, GitState>, collapsed: Set<string>) {
  const epics = { [epicKey("/w/zeta", 100)]: epic("/w/zeta", 100, [101]) };
  const active = new Set([epicKey("/w/zeta", 100)]);
  return railOrderRaw(
    sessions,
    git,
    noReview,
    noRework,
    1000,
    "all",
    {},
    epics,
    active,
    new Set(),
    // a collapsed stage is ignored: the Repo layout renders no stage heading
    new Set([GROUP_KEY_BY_STAGE.active]),
    {},
    [],
    collapsed,
  );
}

test("railOrder (Repo layout): epic groups first, then repos alphabetically, stage order within", () => {
  const sessions = [
    session("z-run", false, "running", null, "/w/zeta"),
    session("z-epic", false, "running", 101, "/w/zeta"),
    session("a-green", false, "idle", null, "/w/alpha"),
    session("a-run", false, "running", null, "/w/alpha"),
    session("z-ready", true, "idle", null, "/w/zeta"),
  ];
  const order = repoRail(sessions, { "a-green": git("open", "success") }, new Set());
  expect(order).toEqual(["z-epic", "a-run", "a-green", "z-run", "z-ready"]);
});

test("railOrder (Repo layout): a collapsed repo contributes no rows", () => {
  const sessions = [
    session("a1", false, "running", null, "/w/alpha"),
    session("z1", false, "running", null, "/w/zeta"),
  ];
  expect(repoRail(sessions, {}, new Set(["/w/alpha"]))).toEqual(["z1"]);
});

test("railLocationsOf (Repo layout): the lifecycle rest sits in repo sections", () => {
  const host = { instanceId: "m1", name: "Mac", platform: "macos" };
  const local = session("l", false, "idle", null, "/w/shepherd");
  const mirroredSession = { ...session("r", false, "idle", null, "/Users/x/shepherd"), host };
  const locs = railLocationsOf(
    [local],
    {},
    noReview,
    noRework,
    1000,
    {},
    new Set(),
    [mirroredSession],
    true,
  );
  expect(locs.get("l")).toEqual({ kind: "repo", key: "/w/shepherd" });
  expect(locs.get("r")).toEqual({ kind: "repo", key: "/w/shepherd" });
});

// altComboKey — physical KeyboardEvent.code → keynav key vocabulary

test("altComboKey maps j/k letter codes", () => {
  expect(altComboKey("KeyJ")).toBe("j");
  expect(altComboKey("KeyK")).toBe("k");
});

test("altComboKey does not map KeyG (needs-you jump retired from Alt combos)", () => {
  expect(altComboKey("KeyG")).toBeNull();
});

test("altComboKey maps arrow codes", () => {
  expect(altComboKey("ArrowDown")).toBe("arrowdown");
  expect(altComboKey("ArrowUp")).toBe("arrowup");
});

test("altComboKey leaves Alt+arrows to the focused terminal", () => {
  expect(altComboKey("ArrowDown", true)).toBeNull();
  expect(altComboKey("ArrowUp", true)).toBeNull();
});

test("altComboKey keeps the other session switchers available from the terminal", () => {
  for (const [code, key] of [
    ["KeyJ", "j"],
    ["KeyK", "k"],
    ["Tab", "tab"],
    ["BracketLeft", "["],
    ["BracketRight", "]"],
    ["Digit1", "1"],
    ["Digit9", "9"],
  ]) {
    expect(altComboKey(code, true)).toBe(key);
  }
});

test("altComboKey maps Digit1–Digit9 to '1'–'9'", () => {
  for (let n = 1; n <= 9; n++) {
    expect(altComboKey(`Digit${n}`)).toBe(String(n));
  }
});

test("altComboKey maps Tab + bracket session-switch codes", () => {
  // Tab is direction-agnostic here (Shift resolved by the window handler);
  // brackets match on physical e.code because macOS Option+]/[ type other glyphs.
  expect(altComboKey("Tab")).toBe("tab");
  expect(altComboKey("BracketRight")).toBe("]");
  expect(altComboKey("BracketLeft")).toBe("[");
});

test("altComboKey returns null for non-combo codes", () => {
  expect(altComboKey("KeyN")).toBeNull();
  expect(altComboKey("Digit0")).toBeNull();
  expect(altComboKey("Numpad1")).toBeNull();
  expect(altComboKey("Escape")).toBeNull();
  expect(altComboKey("")).toBeNull();
});

// jumpDigitIndex — command-bar Alt+digit → 0-based result index

function altDigit(
  code: string,
  mods: Partial<Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">> = {},
): KeyboardEvent {
  // Only the fields jumpDigitIndex reads; `key` intentionally differs from `code` to prove
  // the helper keys off physical `e.code` (macOS Option+1 emits "¡", not "1").
  return {
    code,
    key: code === "Digit1" ? "¡" : code,
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    ...mods,
  } as KeyboardEvent;
}

test("jumpDigitIndex maps Alt+Digit1–9 to indices 0–8", () => {
  for (let n = 1; n <= 9; n++) {
    expect(jumpDigitIndex(altDigit(`Digit${n}`))).toBe(n - 1);
  }
});

test("jumpDigitIndex maps Alt+Digit0 to index 9 (the tenth row)", () => {
  expect(jumpDigitIndex(altDigit("Digit0"))).toBe(9);
});

test("jumpDigitIndex keys off physical e.code, not e.key (macOS Option glyph)", () => {
  // Alt+1 on a US Mac layout reports key "¡" but code "Digit1".
  const e = altDigit("Digit1");
  expect(e.key).toBe("¡");
  expect(jumpDigitIndex(e)).toBe(0);
});

test("jumpDigitIndex rejects Numpad digits (Windows alt-code input method)", () => {
  for (let n = 0; n <= 9; n++) {
    expect(jumpDigitIndex(altDigit(`Numpad${n}`))).toBeNull();
  }
});

test("jumpDigitIndex requires Alt with no other modifier", () => {
  expect(jumpDigitIndex(altDigit("Digit1", { altKey: false }))).toBeNull();
  expect(jumpDigitIndex(altDigit("Digit1", { ctrlKey: true }))).toBeNull();
  expect(jumpDigitIndex(altDigit("Digit1", { metaKey: true }))).toBeNull();
  expect(jumpDigitIndex(altDigit("Digit1", { shiftKey: true }))).toBeNull();
});

test("jumpDigitIndex returns null for non-digit codes", () => {
  expect(jumpDigitIndex(altDigit("KeyA"))).toBeNull();
  expect(jumpDigitIndex(altDigit("Enter"))).toBeNull();
  expect(jumpDigitIndex(altDigit("Minus"))).toBeNull();
});

test("isPinChord matches Alt+KeyP only, by physical code", () => {
  expect(isPinChord(altDigit("KeyP"))).toBe(true);
  expect(isPinChord({ ...altDigit("KeyP"), key: "π" } as KeyboardEvent)).toBe(true);
  expect(isPinChord(altDigit("KeyP", { altKey: false }))).toBe(false);
  expect(isPinChord(altDigit("KeyP", { ctrlKey: true }))).toBe(false);
  expect(isPinChord(altDigit("KeyP", { metaKey: true }))).toBe(false);
  expect(isPinChord(altDigit("KeyP", { shiftKey: true }))).toBe(false);
  expect(isPinChord(altDigit("KeyO"))).toBe(false);
});

// ── isSettingsChord / settingsChordHint — the Cmd/Ctrl+, open-Settings chord ──

function chordEvent(
  key: string,
  mods: Partial<Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">> = {},
): KeyboardEvent {
  return {
    key,
    code: "",
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    ...mods,
  } as KeyboardEvent;
}

test("isSettingsChord matches Ctrl+, and Cmd+,", () => {
  expect(isSettingsChord(chordEvent(",", { ctrlKey: true }))).toBe(true);
  expect(isSettingsChord(chordEvent(",", { metaKey: true }))).toBe(true);
});

test("isSettingsChord rejects extra modifiers", () => {
  expect(isSettingsChord(chordEvent(",", { ctrlKey: true, altKey: true }))).toBe(false);
  expect(isSettingsChord(chordEvent(",", { metaKey: true, shiftKey: true }))).toBe(false);
});

test("isSettingsChord rejects a bare comma and other chords", () => {
  expect(isSettingsChord(chordEvent(","))).toBe(false);
  expect(isSettingsChord(chordEvent("k", { ctrlKey: true }))).toBe(false);
});

test("settingsChordHint formats per platform", () => {
  expect(settingsChordHint(true)).toBe("⌘,");
  expect(settingsChordHint(false)).toBe("Ctrl+,");
});

test("isAssistantChord matches Ctrl+J and Cmd+J, case-insensitively", () => {
  expect(isAssistantChord(chordEvent("j", { ctrlKey: true }))).toBe(true);
  expect(isAssistantChord(chordEvent("j", { metaKey: true }))).toBe(true);
  expect(isAssistantChord(chordEvent("J", { metaKey: true }))).toBe(true);
});

test("isAssistantChord rejects extra modifiers, a bare j and other chords", () => {
  expect(isAssistantChord(chordEvent("j", { ctrlKey: true, altKey: true }))).toBe(false);
  expect(isAssistantChord(chordEvent("j", { metaKey: true, shiftKey: true }))).toBe(false);
  expect(isAssistantChord(chordEvent("j"))).toBe(false);
  expect(isAssistantChord(chordEvent("k", { ctrlKey: true }))).toBe(false);
});

test("assistantChordHint formats per platform", () => {
  expect(assistantChordHint(true)).toBe("⌘J");
  expect(assistantChordHint(false)).toBe("Ctrl+J");
});

test("isPtySuppressedChord unions the command-bar, settings and assistant chords", () => {
  expect(isPtySuppressedChord(chordEvent("k", { ctrlKey: true }))).toBe(true);
  expect(isPtySuppressedChord(chordEvent(",", { metaKey: true }))).toBe(true);
  expect(isPtySuppressedChord(chordEvent("j", { ctrlKey: true }))).toBe(true);
  expect(isPtySuppressedChord(chordEvent("k", {}))).toBe(false);
  expect(isPtySuppressedChord(chordEvent(",", { ctrlKey: true, shiftKey: true }))).toBe(false);
});

// Mirrored sessions (#3055): keyboard navigation reaches them where the rail renders them.
test("railOrder reaches mirrored sessions in their lifecycle sections, honouring lens and collapse", () => {
  const host = { instanceId: "m1", name: "MacBook", platform: "macos" };
  const connection = { state: "connected" as const, since: 1 };
  const remote = (id: string, over: Partial<Session>) =>
    ({ ...session(id, false, "idle"), host, connection, ...over }) as Session;
  const local = [session("a"), { ...session("g", false, "idle"), createdAt: 10 }];
  const gitMap = { g: git("open", "success") };
  const mirrored = [
    remote("rg", { git: git("open", "success"), createdAt: 20 }),
    remote("rr", { status: "running" }),
  ];
  const order = (filter: HerdFilter, collapsed: ReadonlySet<string> = new Set()) =>
    railOrderRaw(
      local,
      gitMap,
      noReview,
      noRework,
      Date.now(),
      filter,
      {},
      {},
      new Set(),
      new Set(),
      collapsed,
      {},
      mirrored,
    );
  expect(order("all")).toEqual(["a", "rr", "g", "rg"]);
  expect(order("ready")).toEqual(["g", "rg"]);
  expect(order("all", new Set([GROUP_KEY_BY_STAGE.awaitingMerge]))).toEqual(["a", "rr"]);
  const where = railLocationsOf(
    local,
    gitMap,
    noReview,
    noRework,
    Date.now(),
    {},
    new Set(),
    mirrored,
  );
  expect(where.get("rg")).toEqual({ kind: "stage", key: GROUP_KEY_BY_STAGE.awaitingMerge });
});

test("railOrder: an active epic without child sessions (#3814) adds no rows; the rest is unchanged", () => {
  const epics = {
    [epicKey("/r", 100)]: epic("/r", 100, [101]),
    [epicKey("/r", 200)]: epic("/r", 200, [201]),
  };
  const g100 = session("g100", false, "running", 101);
  const rest1 = session("rest1", false, "running", null);
  // #200 is active but session-less; it renders as an empty header, which holds no row to visit
  expect(
    railOrder([rest1, g100], {}, noReview, 1000, "all", {}, epics, new Set(Object.keys(epics))),
  ).toEqual(["g100", "rest1"]);
});

// A session the drain sent to another machine for an epic child joins that epic's group
// (matched by `child.elsewhere`), so keyboard navigation finds it in the epic block.
test("railOrder/railLocationsOf: a mirrored epic child sits in its epic group, not the lifecycle tail", () => {
  const host = { instanceId: "m1", name: "MacBook", platform: "macos" };
  const connection = { state: "connected" as const, since: 1 };
  const e = epic("/r", 100, [101, 102]);
  e.children[1] = { ...e.children[1], elsewhere: { host, sessionId: "rc", prNumber: null } };
  const epics = { [epicKey("/r", 100)]: e };
  const active = new Set([epicKey("/r", 100)]);
  const local = [session("g101", false, "running", 101), session("rest", false, "running")];
  const remoteChild = {
    ...session("rc", false, "running", 102, "/Users/x/r"),
    host,
    connection,
  } as Session;
  const remoteLoose = {
    ...session("rl", false, "running", 7, "/Users/x/r"),
    host,
    connection,
  } as Session;
  const order = (collapsed: Set<string> = new Set()) =>
    railOrderRaw(
      local,
      {},
      noReview,
      noRework,
      1000,
      "all",
      {},
      epics,
      active,
      collapsed,
      new Set(),
      {},
      [remoteChild, remoteLoose],
    );
  const open = order();
  expect(open.slice(0, 2).sort()).toEqual(["g101", "rc"]);
  expect(open.slice(2).sort()).toEqual(["rest", "rl"]);
  expect(order(new Set([epicKey("/r", 100)])).sort()).toEqual(["rest", "rl"]);
  const where = railLocationsOf(local, {}, noReview, noRework, 1000, epics, active, [
    remoteChild,
    remoteLoose,
  ]);
  expect(where.get("rc")).toEqual({ kind: "epic", key: epicKey("/r", 100) });
  expect(where.get("rl")?.kind).toBe("stage");
});

test("railOrder under Ready walks a running session with an open operator request", () => {
  const list = [session("run"), session("ask")];
  const order = railOrderRaw(
    list,
    {},
    () => false,
    () => false,
    1000,
    "ready",
    {},
    {},
    new Set(),
    new Set(),
    new Set(),
    {},
    [],
    null,
    new Set(),
    new Set(["ask"]),
  );
  expect(order).toEqual(["ask"]);
});
