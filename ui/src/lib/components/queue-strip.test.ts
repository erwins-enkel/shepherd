import { describe, it, expect } from "vitest";
import { m } from "#lib/paraglide/messages.js";
import {
  activeMergeTrain,
  chipHasTelemetry,
  chipRailVisible,
  configFetchText,
  enabledDrains,
  mergeTrainIsAttention,
  mergeTrainLabel,
  pausedText,
  pickRepoSwitchTarget,
  projectChipKey,
  queueOpenable,
  repoChipRows,
  nextRepoFilter,
  staleFilterRepos,
  shouldFollowFilterToRepo,
  followRepoFilter,
  unplacedChipKeys,
} from "./queue-strip";
import type { RepoChip } from "./queue-strip";
import type { BlockState } from "../triage";
import type { AutoMergeStatus, DrainStatus, Session } from "../types";

function drain(over: Partial<DrainStatus>): DrainStatus {
  return {
    repoPath: "/repos/a",
    enabled: true,
    paused: false,
    reason: null,
    detail: null,
    queued: 0,
    inFlight: 0,
    max: 1,
    epicParent: null,
    ...over,
  };
}

describe("enabledDrains", () => {
  it("drops disabled repos and sorts by path", () => {
    const rows = enabledDrains({
      z: drain({ repoPath: "/repos/z" }),
      a: drain({ repoPath: "/repos/a" }),
      off: drain({ repoPath: "/repos/b", enabled: false }),
    });
    expect(rows.map((d) => d.repoPath)).toEqual(["/repos/a", "/repos/z"]);
  });

  it("returns an empty list when nothing is enabled", () => {
    expect(enabledDrains({ a: drain({ enabled: false }) })).toEqual([]);
  });
});

describe("queueOpenable", () => {
  it("is true when items are queued", () => {
    expect(queueOpenable(drain({ queued: 3 }))).toBe(true);
  });
  it("is false when the queue is empty", () => {
    expect(queueOpenable(drain({ queued: 0 }))).toBe(false);
  });
});

describe("pausedText", () => {
  // #1757: this switch IS reached (the code is `paused`), so without a case the generic
  // "paused" copy would hide a nameable, actionable cause.
  it("names memory pressure, which queues the next spawn", () => {
    expect(pausedText(drain({ paused: true, reason: "memory_pressure", detail: null }))).toBe(
      m.drain_paused_memory(),
    );
  });

  it("maps epic_base_unavailable with its branch", () => {
    expect(
      pausedText(drain({ paused: true, reason: "epic_base_unavailable", detail: "epic/9-x" })),
    ).toContain("epic/9-x");
  });

  it("maps the base-freshness holds (#3101)", () => {
    expect(pausedText(drain({ paused: true, reason: "epic_base_stale", detail: "epic/9-x" }))).toBe(
      m.drain_paused_epic_base_stale({ branch: "epic/9-x" }),
    );
    expect(
      pausedText(drain({ paused: true, reason: "epic_base_conflict", detail: "epic/9-x" })),
    ).toBe(m.drain_paused_epic_base_conflict({ branch: "epic/9-x" }));
    expect(
      pausedText(drain({ paused: true, reason: "epic_predecessor_unlanded", detail: "#5" })),
    ).toBe(m.drain_paused_epic_predecessor({ epics: "#5" }));
  });

  it("maps bootstrap_incomplete with a readable missing list (#3105)", () => {
    expect(
      pausedText(drain({ paused: true, reason: "bootstrap_incomplete", detail: "P2,P3,P4" })),
    ).toBe(m.drain_paused_bootstrap({ missing: "P2, P3, P4" }));
  });

  it("maps the spawn gates to the profile, CLI or target repo (#3452)", () => {
    expect(
      pausedText(drain({ paused: true, reason: "sandbox_interactive", detail: "standard" })),
    ).toBe(m.drain_paused_sandbox_interactive());
    expect(
      pausedText(drain({ paused: true, reason: "sandbox_provider_unconfined", detail: "codex" })),
    ).toBe(m.drain_paused_sandbox_provider({ cli: m.agent_provider_codex() }));
    expect(
      pausedText(
        drain({ paused: true, reason: "sandbox_backend_unavailable", detail: "autonomous" }),
      ),
    ).toBe(m.drain_paused_sandbox_backend());
    expect(
      pausedText(
        drain({ paused: true, reason: "sandbox_egress_unavailable", detail: "autonomous" }),
      ),
    ).toBe(m.drain_paused_sandbox_egress());
    expect(
      pausedText(drain({ paused: true, reason: "target_repo_drain_off", detail: "org/b" })),
    ).toBe(m.drain_paused_target_repo_drain_off({ repo: "org/b" }));
  });

  it("maps epic_claim_orphaned to the claimed child, not the generic pause (#4025)", () => {
    expect(pausedText(drain({ paused: true, reason: "epic_claim_orphaned", detail: "239" }))).toBe(
      m.drain_paused_epic_claim_orphaned({ num: "239" }),
    );
  });

  it("maps epic_unreadable to its own copy, not the generic pause", () => {
    expect(pausedText(drain({ paused: true, reason: "epic_unreadable" }))).toBe(
      m.drain_paused_epic_unreadable(),
    );
  });

  it("maps blocked with its designation", () => {
    expect(pausedText(drain({ paused: true, reason: "blocked", detail: "TASK-07" }))).toContain(
      "TASK-07",
    );
  });
  it("maps usage with its percentage", () => {
    expect(pausedText(drain({ paused: true, reason: "usage", detail: "80" }))).toContain("80");
  });
  it("maps usage with both the usage and the ceiling when the ceiling is known", () => {
    expect(
      pausedText(drain({ paused: true, reason: "usage", detail: "81", usageCeilingPct: 80 })),
    ).toBe(m.drain_paused_usage_ceiling({ pct: "81", ceiling: 80 }));
  });
  it("falls back to the generic line for an unknown reason", () => {
    const generic = pausedText(drain({ paused: true, reason: null }));
    expect(generic).toBe(pausedText(drain({ paused: true, reason: "something-else" })));
    expect(generic.length).toBeGreaterThan(0);
  });
  it("maps changes_requested to drain_paused_changes", () => {
    const text = pausedText(drain({ paused: true, reason: "changes_requested", detail: null }));
    expect(text.length).toBeGreaterThan(0);
    // must differ from the generic fallback so it's actually the correct branch
    expect(text).not.toBe(pausedText(drain({ paused: true, reason: null })));
  });
  it("maps error to drain_paused_error", () => {
    const text = pausedText(drain({ paused: true, reason: "error", detail: null }));
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toBe(pausedText(drain({ paused: true, reason: null })));
  });
  it("maps credits to drain_paused_credits", () => {
    const text = pausedText(drain({ paused: true, reason: "credits", detail: "0.29" }));
    expect(text.length).toBeGreaterThan(0);
    // must differ from the generic fallback so it's actually the correct branch
    expect(text).not.toBe(pausedText(drain({ paused: true, reason: null })));
  });
  it("does not throw when detail is null", () => {
    expect(() =>
      pausedText(drain({ paused: true, reason: "blocked", detail: null })),
    ).not.toThrow();
    expect(
      pausedText(drain({ paused: true, reason: "blocked", detail: null })).length,
    ).toBeGreaterThan(0);
  });
});

// ─── merge-train helpers ───────────────────────────────────────────────────

function am(over: Partial<AutoMergeStatus>): AutoMergeStatus {
  return {
    repoPath: "/repos/a",
    enabled: true,
    state: null,
    detail: null,
    sessionId: null,
    ...over,
  };
}

describe("activeMergeTrain", () => {
  it("drops idle (null-state) entries", () => {
    expect(activeMergeTrain({ a: am({ state: null }) })).toEqual([]);
  });

  it("keeps non-null states and sorts by path", () => {
    const rows = activeMergeTrain({
      z: am({ repoPath: "/repos/z", state: "merging" }),
      a: am({ repoPath: "/repos/a", state: "rebasing" }),
      idle: am({ repoPath: "/repos/idle", state: null }),
    });
    expect(rows.map((r) => r.repoPath)).toEqual(["/repos/a", "/repos/z"]);
  });

  it("returns empty list for empty record", () => {
    expect(activeMergeTrain({})).toEqual([]);
  });
});

describe("mergeTrainIsAttention", () => {
  it("flags merge_error as attention", () => {
    expect(mergeTrainIsAttention("merge_error")).toBe(true);
  });
  it("flags rebase_cap as attention", () => {
    expect(mergeTrainIsAttention("rebase_cap")).toBe(true);
  });
  it("does not flag merging as attention", () => {
    expect(mergeTrainIsAttention("merging")).toBe(false);
  });
  it("does not flag rebasing as attention", () => {
    expect(mergeTrainIsAttention("rebasing")).toBe(false);
  });
});

describe("mergeTrainLabel", () => {
  it("returns non-empty string for merging", () => {
    expect(mergeTrainLabel("merging").length).toBeGreaterThan(0);
  });
  it("returns non-empty string for rebasing", () => {
    expect(mergeTrainLabel("rebasing").length).toBeGreaterThan(0);
  });
  it("returns non-empty string for merge_error", () => {
    expect(mergeTrainLabel("merge_error").length).toBeGreaterThan(0);
  });
  it("returns non-empty string for rebase_cap", () => {
    expect(mergeTrainLabel("rebase_cap").length).toBeGreaterThan(0);
  });
  it("returns empty string for null (idle)", () => {
    expect(mergeTrainLabel(null)).toBe("");
  });
  it("returns empty string for unknown state", () => {
    expect(mergeTrainLabel("something-else")).toBe("");
  });
  it("merge_error label differs from merging label", () => {
    expect(mergeTrainLabel("merge_error")).not.toBe(mergeTrainLabel("merging"));
  });
});

// ─── repoChipRows ─────────────────────────────────────────────────────────────

function session(over: Partial<Session>): Session {
  return {
    id: "s1",
    desig: "TASK-01",
    name: "test session",
    prompt: "",
    repoPath: "/repos/a",
    baseBranch: "main",
    branch: null,
    worktreePath: "",
    isolated: false,
    herdrSession: "",
    herdrAgentId: "",
    claudeSessionId: "",
    model: null,
    status: "running",
    readyToMerge: false,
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
    issueNumber: null,
    lastState: "",
    createdAt: 0,
    updatedAt: 0,
    archivedAt: null,
    haltReason: null,
    haltedAt: null,
    manualSteps: [],
    manualStepsAckedAt: null,
    experimentId: null,
    experimentRole: null,
    ...over,
  };
}

describe("repoChipRows", () => {
  it("returns empty array when sessions list is empty", () => {
    expect(repoChipRows([], {})).toEqual([]);
  });

  it("excludes archived sessions; repo with only archived sessions gets no chip", () => {
    const chips = repoChipRows(
      [
        session({ repoPath: "/repos/a", status: "archived" }),
        session({ id: "s2", repoPath: "/repos/b", status: "running" }),
      ],
      {},
    );
    expect(chips.map((c) => c.repoPath)).toEqual(["/repos/b"]);
  });

  it("count reflects non-archived sessions per repo across all live statuses", () => {
    const chips = repoChipRows(
      [
        session({ id: "s1", repoPath: "/repos/a", status: "running" }),
        session({ id: "s2", repoPath: "/repos/a", status: "idle" }),
        session({ id: "s3", repoPath: "/repos/a", status: "blocked" }),
        session({ id: "s4", repoPath: "/repos/a", status: "done" }),
        session({ id: "s5", repoPath: "/repos/a", status: "archived" }), // excluded
      ],
      {},
    );
    expect(chips).toHaveLength(1);
    expect(chips[0].count).toBe(4);
  });

  it("attaches enabled drain, does NOT attach disabled drain", () => {
    const chips = repoChipRows(
      [session({ repoPath: "/repos/a" }), session({ id: "s2", repoPath: "/repos/b" })],
      {
        a: drain({ repoPath: "/repos/a", enabled: true, inFlight: 2 }),
        b: drain({ repoPath: "/repos/b", enabled: false, inFlight: 5 }),
      },
    );
    const a = chips.find((c) => c.repoPath === "/repos/a")!;
    const b = chips.find((c) => c.repoPath === "/repos/b")!;
    expect(a.drain?.inFlight).toBe(2);
    expect(b.drain).toBeNull();
  });

  it("sorted ascending by repoPath", () => {
    const chips = repoChipRows(
      [session({ id: "s1", repoPath: "/repos/z" }), session({ id: "s2", repoPath: "/repos/a" })],
      {},
    );
    expect(chips.map((c) => c.repoPath)).toEqual(["/repos/a", "/repos/z"]);
  });
});

// ─── repoChipRows with sessions mirrored from other machines (#2762) ──────────

describe("repoChipRows — mirrored sessions", () => {
  const repos = [
    { path: "/home/k/murmur", realPath: "/srv/murmur", remoteSlug: "kai/murmur" },
    { path: "/home/k/scratch", realPath: "/home/k/scratch" },
  ];
  const mac = (id: string, over: Partial<Session> = {}) =>
    session({
      id,
      repoPath: `/Users/k/${id}`,
      host: { instanceId: "m1", name: "macbook", platform: "macos" },
      connection: { state: "connected", since: 1 },
      ...over,
    });

  it("counts every machine's sessions of a project on its local chip", () => {
    const chips = repoChipRows(
      [session({ id: "l1", repoPath: "/srv/murmur" })],
      {},
      [mac("r1", { remoteSlug: "kai/murmur" }), mac("r2", { remoteSlug: "Kai/Murmur" })],
      repos,
    );
    expect(chips).toEqual([{ repoPath: "/srv/murmur", count: 3, drain: null }]);
  });

  it("keeps the chip, keyed by the checkout's realpath, once only other machines run it", () => {
    const chips = repoChipRows(
      [],
      {},
      [mac("r1", { remoteSlug: "kai/murmur" }), mac("r2", { remoteSlug: "kai/murmur" })],
      repos,
    );
    expect(chips).toEqual([{ repoPath: "/srv/murmur", count: 2, drain: null }]);
    expect(staleFilterRepos(new Set(["/srv/murmur"]), chips)).toEqual([]);
  });

  it("adds to a local chip keyed by the checkout's raw path", () => {
    const chips = repoChipRows(
      [session({ id: "l1", repoPath: "/home/k/murmur" })],
      {},
      [mac("r1", { remoteSlug: "kai/murmur" })],
      repos,
    );
    expect(chips).toEqual([{ repoPath: "/home/k/murmur", count: 2, drain: null }]);
  });

  it("gives a project only another machine has a chip of its own", () => {
    const chips = repoChipRows(
      [session({ id: "l1", repoPath: "/srv/murmur" })],
      {},
      [mac("r1", { remoteSlug: "Acme/App" }), mac("r2", { remoteSlug: "acme/app" })],
      repos,
    );
    expect(chips).toEqual([
      { repoPath: "/srv/murmur", count: 1, drain: null },
      { repoPath: "project:acme/app", count: 2, drain: null },
    ]);
  });

  it("leaves out a mirrored session without a project and an archived one", () => {
    const chips = repoChipRows(
      [],
      {},
      [mac("r1"), mac("r2", { remoteSlug: "kai/murmur", status: "archived" })],
      repos,
    );
    expect(chips).toEqual([]);
  });

  it("counts toward every live checkout of the same project, else the first by realpath", () => {
    const twice = [
      ...repos,
      { path: "/home/k/murmur-2", realPath: "/home/k/murmur-2", remoteSlug: "kai/murmur" },
    ];
    const both = repoChipRows(
      [
        session({ id: "l1", repoPath: "/srv/murmur" }),
        session({ id: "l2", repoPath: "/home/k/murmur-2" }),
      ],
      {},
      [mac("r1", { remoteSlug: "kai/murmur" })],
      twice,
    );
    expect(both.map((c) => [c.repoPath, c.count])).toEqual([
      ["/home/k/murmur-2", 2],
      ["/srv/murmur", 2],
    ]);
    const none = repoChipRows([], {}, [mac("r1", { remoteSlug: "kai/murmur" })], twice);
    expect(none.map((c) => [c.repoPath, c.count])).toEqual([["/home/k/murmur-2", 1]]);
  });

  it("counts on a lightweight checkout matched by its origin (originSlug)", () => {
    const light = [{ path: "/home/k/light", realPath: "/home/k/light", originSlug: "acct/light" }];
    const chips = repoChipRows([], {}, [mac("r1", { remoteSlug: "Acct/Light" })], light);
    expect(chips).toEqual([{ repoPath: "/home/k/light", count: 1, drain: null }]);
  });

  it("keeps the project chip when the only checkout names no project (escaping symlink)", () => {
    const escaped = [{ path: "/home/k/light", realPath: "/elsewhere/light" }];
    const chips = repoChipRows([], {}, [mac("r1", { remoteSlug: "acct/light" })], escaped);
    expect(chips).toEqual([{ repoPath: "project:acct/light", count: 1, drain: null }]);
  });
});

// ─── projectChipKey / unplacedChipKeys: a checkout appearing after page load ──

describe("projectChipKey", () => {
  const chip = (repoPath: string): RepoChip => ({ repoPath, count: 1, drain: null });
  const repos = [
    { path: "/home/k/murmur", realPath: "/srv/murmur", remoteSlug: "kai/murmur" },
    { path: "/home/k/light", realPath: "/home/k/light", originSlug: "acct/light" },
    { path: "/home/k/other", realPath: "/home/k/other", remoteSlug: "kai/other" },
  ];

  it("names the chip of a checkout of the project, whatever the case of the slugs", () => {
    const chips = [chip("/home/k/other"), chip("/srv/murmur")];
    expect(projectChipKey("project:Kai/Murmur", chips, repos)).toBe("/srv/murmur");
  });

  it("matches a chip keyed by the checkout's raw path too", () => {
    expect(projectChipKey("project:kai/murmur", [chip("/home/k/murmur")], repos)).toBe(
      "/home/k/murmur",
    );
  });

  it("matches a lightweight checkout by its originSlug", () => {
    expect(projectChipKey("project:acct/light", [chip("/home/k/light")], repos)).toBe(
      "/home/k/light",
    );
  });

  it("is null while no chip covers the project, and for a checkout path", () => {
    expect(projectChipKey("project:kai/murmur", [chip("/home/k/other")], repos)).toBeNull();
    expect(projectChipKey("project:acme/app", [chip("/srv/murmur")], repos)).toBeNull();
    expect(projectChipKey("/srv/murmur", [chip("/srv/murmur")], repos)).toBeNull();
  });
});

describe("unplacedChipKeys", () => {
  const chip = (repoPath: string): RepoChip => ({ repoPath, count: 1, drain: null });
  const repos = [{ path: "/home/k/murmur", realPath: "/srv/murmur" }];

  it("lists project keys and paths no repo entry knows; known raw or real paths are placed", () => {
    const chips = [
      chip("/home/k/murmur"),
      chip("/srv/murmur"),
      chip("/home/k/new-clone"),
      chip("project:acme/app"),
    ];
    expect(unplacedChipKeys(chips, repos)).toEqual(["/home/k/new-clone", "project:acme/app"]);
  });
});

// ─── chipRailVisible ──────────────────────────────────────────────────────────

describe("chipRailVisible", () => {
  function chip(repoPath: string): RepoChip {
    return { repoPath, count: 1, drain: null };
  }
  const none: ReadonlySet<string> = new Set();

  it("false for empty array", () => {
    expect(chipRailVisible([], none)).toBe(false);
  });

  it("false for 1 chip", () => {
    expect(chipRailVisible([chip("/repos/a")], none)).toBe(false);
  });

  it("true for 2 chips", () => {
    expect(chipRailVisible([chip("/repos/a"), chip("/repos/b")], none)).toBe(true);
  });

  it("true for 3+ chips", () => {
    expect(chipRailVisible([chip("/repos/a"), chip("/repos/b"), chip("/repos/c")], none)).toBe(
      true,
    );
  });

  it("true for 1 chip when filter matches that chip (lone-repo filter stays visible)", () => {
    expect(chipRailVisible([chip("/repos/a")], new Set(["/repos/a"]))).toBe(true);
  });

  it("false for 1 chip when filter is a different repo (filter on repo with no chip)", () => {
    expect(chipRailVisible([chip("/repos/a")], new Set(["/repos/b"]))).toBe(false);
  });

  it("false for empty array with an active filter", () => {
    expect(chipRailVisible([], new Set(["/repos/a"]))).toBe(false);
  });

  it("true when a multi-selection includes a live chip", () => {
    expect(
      chipRailVisible([chip("/repos/a"), chip("/repos/b")], new Set(["/repos/a", "/repos/b"])),
    ).toBe(true);
  });
});

// ─── chipHasTelemetry ─────────────────────────────────────────────────────────

describe("chipHasTelemetry", () => {
  function chip(over: Partial<RepoChip>): RepoChip {
    return { repoPath: "/repos/a", count: 1, drain: null, ...over };
  }

  it("false when no drain", () => {
    expect(chipHasTelemetry(chip({}))).toBe(false);
  });

  it("false when drain is enabled but idle (nothing in flight, queued or paused)", () => {
    expect(chipHasTelemetry(chip({ drain: drain({}) }))).toBe(false);
  });

  it("true when the repo-rules fetch keeps failing (#4303)", () => {
    const failing = { failures: 3, retryAt: 0 };
    expect(chipHasTelemetry(chip({ drain: drain({ configFetchFailing: failing }) }))).toBe(true);
  });

  it("true when drain has agents in flight", () => {
    expect(chipHasTelemetry(chip({ drain: drain({ inFlight: 1 }) }))).toBe(true);
  });

  it("true when drain has queued issues", () => {
    expect(chipHasTelemetry(chip({ drain: drain({ queued: 1 }) }))).toBe(true);
  });

  it("true when drain is paused", () => {
    expect(chipHasTelemetry(chip({ drain: drain({ paused: true }) }))).toBe(true);
  });
});

// ─── nextRepoFilter ───────────────────────────────────────────────────────────

describe("nextRepoFilter", () => {
  it("plain click on empty selects that one repo", () => {
    expect([...nextRepoFilter(new Set(), "/repos/a", false)]).toEqual(["/repos/a"]);
  });

  it("plain click collapses a multi-selection to just the clicked repo", () => {
    expect([...nextRepoFilter(new Set(["/repos/a", "/repos/b"]), "/repos/c", false)]).toEqual([
      "/repos/c",
    ]);
  });

  it("plain click on the sole selected repo clears the filter (toggle-off)", () => {
    expect([...nextRepoFilter(new Set(["/repos/a"]), "/repos/a", false)]).toEqual([]);
  });

  it("plain click on one of several selected resets to that one (not a toggle-off)", () => {
    expect([...nextRepoFilter(new Set(["/repos/a", "/repos/b"]), "/repos/a", false)]).toEqual([
      "/repos/a",
    ]);
  });

  it("Shift+click adds a repo to the selection", () => {
    expect([...nextRepoFilter(new Set(["/repos/a"]), "/repos/b", true)].sort()).toEqual([
      "/repos/a",
      "/repos/b",
    ]);
  });

  it("Shift+click removes an already-selected repo", () => {
    expect([...nextRepoFilter(new Set(["/repos/a", "/repos/b"]), "/repos/a", true)]).toEqual([
      "/repos/b",
    ]);
  });

  it("Shift+click removing the last repo yields the empty (all-repos) set", () => {
    expect([...nextRepoFilter(new Set(["/repos/a"]), "/repos/a", true)]).toEqual([]);
  });

  it("does not mutate the input set", () => {
    const current = new Set(["/repos/a"]);
    nextRepoFilter(current, "/repos/b", true);
    expect([...current]).toEqual(["/repos/a"]);
  });
});

// ─── staleFilterRepos ─────────────────────────────────────────────────────────

describe("staleFilterRepos", () => {
  function chip(repoPath: string): RepoChip {
    return { repoPath, count: 1, drain: null };
  }

  it("empty when no filter is active", () => {
    expect(staleFilterRepos(new Set(), [chip("/repos/a"), chip("/repos/b")])).toEqual([]);
  });

  it("empty when every selected repo still has a chip", () => {
    expect(
      staleFilterRepos(new Set(["/repos/a", "/repos/b"]), [chip("/repos/a"), chip("/repos/b")]),
    ).toEqual([]);
  });

  it("returns ONLY the vanished repos, not the whole set", () => {
    expect(
      staleFilterRepos(new Set(["/repos/a", "/repos/x"]), [chip("/repos/a"), chip("/repos/b")]),
    ).toEqual(["/repos/x"]);
  });

  it("returns all selected when no chips remain", () => {
    expect(staleFilterRepos(new Set(["/repos/a", "/repos/b"]), []).sort()).toEqual([
      "/repos/a",
      "/repos/b",
    ]);
  });
});

// ─── shouldFollowFilterToRepo ─────────────────────────────────────────────────

describe("shouldFollowFilterToRepo", () => {
  it("false when no filter is active (empty) — 'all repos' already shows the task", () => {
    expect(shouldFollowFilterToRepo(new Set(), "/repos/a")).toBe(false);
  });

  it("false when the filter already covers the new task's repo", () => {
    expect(shouldFollowFilterToRepo(new Set(["/repos/a"]), "/repos/a")).toBe(false);
  });

  it("false when a multi-selection already includes the new task's repo", () => {
    expect(shouldFollowFilterToRepo(new Set(["/repos/a", "/repos/b"]), "/repos/b")).toBe(false);
  });

  it("TRUE when the active filter does not include the new task's repo — would hide it", () => {
    expect(shouldFollowFilterToRepo(new Set(["/repos/a"]), "/repos/b")).toBe(true);
  });
});

// ─── followRepoFilter ─────────────────────────────────────────────────────────

describe("followRepoFilter", () => {
  it("no-op (false) on an empty filter — must not narrow the 'all repos' view", () => {
    const f = new Set<string>();
    expect(followRepoFilter(f, "/repos/a")).toBe(false);
    expect([...f]).toEqual([]);
  });

  it("collapses a single mismatched repo onto the session's repo", () => {
    const f = new Set(["/repos/a"]);
    expect(followRepoFilter(f, "/repos/b")).toBe(true);
    expect([...f]).toEqual(["/repos/b"]);
  });

  it("collapses a multi-selection onto the session's repo (not additive)", () => {
    const f = new Set(["/repos/a", "/repos/b"]);
    expect(followRepoFilter(f, "/repos/c")).toBe(true);
    expect([...f]).toEqual(["/repos/c"]);
  });

  it("no-op (false) when a multi-selection already covers the session's repo", () => {
    const f = new Set(["/repos/a", "/repos/b"]);
    expect(followRepoFilter(f, "/repos/a")).toBe(false);
    expect([...f].sort()).toEqual(["/repos/a", "/repos/b"]);
  });

  it("no-op (false) when the sole selected repo already covers the session's repo", () => {
    const f = new Set(["/repos/a"]);
    expect(followRepoFilter(f, "/repos/a")).toBe(false);
    expect([...f]).toEqual(["/repos/a"]);
  });
});

// ─── pickRepoSwitchTarget ─────────────────────────────────────────────────────

function block(since: number): BlockState {
  return { reason: { shape: "awaiting-input", options: [], tail: [] }, since };
}

describe("pickRepoSwitchTarget", () => {
  it("re-targets onto a session waiting on the user, oldest-blocked first", () => {
    const sessions = [
      session({ id: "a1", repoPath: "/repos/a", status: "running" }),
      session({ id: "b-run", repoPath: "/repos/b", status: "running" }),
      session({ id: "b-new", repoPath: "/repos/b", status: "blocked" }),
      session({ id: "b-old", repoPath: "/repos/b", status: "blocked" }),
    ];
    const blocks = { "b-new": block(200), "b-old": block(100) };
    const sel = sessions[0]; // currently on a session in repo a
    expect(pickRepoSwitchTarget("/repos/b", sessions, blocks, {}, sel)).toBe("b-old");
  });

  it("falls back to the first active (running) session when none are waiting", () => {
    const sessions = [
      session({ id: "a1", repoPath: "/repos/a", status: "running" }),
      session({ id: "b-idle", repoPath: "/repos/b", status: "idle" }),
      session({ id: "b-run", repoPath: "/repos/b", status: "running" }),
    ];
    expect(pickRepoSwitchTarget("/repos/b", sessions, {}, {}, sessions[0])).toBe("b-run");
  });

  it("falls back to the first session in the repo when none are waiting or active", () => {
    const sessions = [
      session({ id: "a1", repoPath: "/repos/a", status: "running" }),
      session({ id: "b-idle", repoPath: "/repos/b", status: "idle" }),
      session({ id: "b-done", repoPath: "/repos/b", status: "done" }),
    ];
    expect(pickRepoSwitchTarget("/repos/b", sessions, {}, {}, sessions[0])).toBe("b-idle");
  });

  it("excludes a working-while-blocked session from the 'waiting' pick", () => {
    const sessions = [
      session({ id: "a1", repoPath: "/repos/a", status: "running" }),
      session({ id: "b-wb", repoPath: "/repos/b", status: "blocked" }),
      session({ id: "b-wait", repoPath: "/repos/b", status: "blocked" }),
    ];
    // b-wb blocked earlier (10) but actively working; b-wait blocked later (50) and truly waiting.
    const blocks = { "b-wb": block(10), "b-wait": block(50) };
    // Without the exclusion oldest-blocked b-wb would win; it's working, so b-wait is the real wait.
    expect(pickRepoSwitchTarget("/repos/b", sessions, blocks, { "b-wb": true }, sessions[0])).toBe(
      "b-wait",
    );
  });

  it("returns null when already on a session in the chosen repo", () => {
    const sessions = [
      session({ id: "b1", repoPath: "/repos/b", status: "running" }),
      session({ id: "b2", repoPath: "/repos/b", status: "blocked" }),
    ];
    expect(
      pickRepoSwitchTarget("/repos/b", sessions, { b2: block(1) }, {}, sessions[0]),
    ).toBeNull();
  });

  it("returns null when the chosen repo has no session", () => {
    const sessions = [session({ id: "a1", repoPath: "/repos/a" })];
    expect(pickRepoSwitchTarget("/repos/empty", sessions, {}, {}, sessions[0])).toBeNull();
  });

  it("re-targets even with no session previously selected", () => {
    const sessions = [session({ id: "b1", repoPath: "/repos/b", status: "running" })];
    expect(pickRepoSwitchTarget("/repos/b", sessions, {}, {}, null)).toBe("b1");
  });

  describe("a repo only other machines still run (#2762)", () => {
    const local = [session({ id: "a1", repoPath: "/repos/a", status: "running" })];
    const mirrored = (sessions: Session[], selectedId: string | null = null) => ({
      sessions,
      selectedId,
    });

    it("lands on the longest-blocked mirrored session first", () => {
      const remote = [
        session({ id: "r-run", status: "running", updatedAt: 1 }),
        session({ id: "r-new", status: "blocked", updatedAt: 200 }),
        session({ id: "r-old", status: "blocked", updatedAt: 100 }),
        session({ id: "r-shelved", status: "blocked", updatedAt: 50, shelved: true }),
      ];
      expect(pickRepoSwitchTarget("/repos/b", local, {}, {}, local[0], {}, mirrored(remote))).toBe(
        "r-old",
      );
    });

    it("then on a running one, then on the first", () => {
      const running = [
        session({ id: "r-idle", status: "idle" }),
        session({ id: "r-run", status: "running" }),
      ];
      expect(pickRepoSwitchTarget("/repos/b", local, {}, {}, local[0], {}, mirrored(running))).toBe(
        "r-run",
      );
      const resting = [
        session({ id: "r-idle", status: "idle" }),
        session({ id: "r-done", status: "done" }),
      ];
      expect(pickRepoSwitchTarget("/repos/b", local, {}, {}, null, {}, mirrored(resting))).toBe(
        "r-idle",
      );
    });

    it("stays put when a mirrored session of the repo is already open", () => {
      const remote = [
        session({ id: "r-idle", status: "idle" }),
        session({ id: "r-blocked", status: "blocked" }),
      ];
      expect(
        pickRepoSwitchTarget("/repos/b", local, {}, {}, null, {}, mirrored(remote, "r-idle")),
      ).toBeNull();
    });

    it("prefers the repo's own local sessions", () => {
      const sessions = [...local, session({ id: "b1", repoPath: "/repos/b", status: "idle" })];
      const remote = [session({ id: "r-blocked", status: "blocked" })];
      expect(
        pickRepoSwitchTarget("/repos/b", sessions, {}, {}, local[0], {}, mirrored(remote)),
      ).toBe("b1");
    });
  });
});

// ── #2059: the stacked hold is an attention state with its own label ──────────

it("flags stacked as attention", () => {
  expect(mergeTrainIsAttention("stacked")).toBe(true);
});

it("returns non-empty string for stacked", () => {
  expect(mergeTrainLabel("stacked").length).toBeGreaterThan(0);
});

describe("configFetchText (#4303)", () => {
  it("is null without a failing fetch", () => {
    expect(configFetchText(drain({}))).toBeNull();
  });

  it("names the failure streak and the next attempt's local time", () => {
    const retryAt = new Date(2026, 10, 29, 14, 5).getTime();
    const time = new Date(retryAt).toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
    });
    expect(configFetchText(drain({ configFetchFailing: { failures: 4, retryAt } }))).toBe(
      m.drain_config_fetch_failing({ failures: 4, time }),
    );
  });
});
