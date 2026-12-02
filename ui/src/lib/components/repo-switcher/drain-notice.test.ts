import { expect, it } from "vitest";
import type { DrainStatus, Session } from "#lib/types.js";
import { drainDestination, type DrainDestination } from "./drain-notice";

const drain = { repoPath: "/checkout", epicParent: 4 } as DrainStatus;
it.each(["error", "changes_requested"])(
  "resolves remote %s by its qualified designation",
  (reason) => {
    const local = { repoPath: "/checkout", id: "local", desig: "TASK-2" } as Session;
    const remote = { id: "remote", desig: "TASK-2", host: { name: "Mac" } } as Session;
    expect(
      drainDestination({ ...drain, reason, detail: "Mac · TASK-2" }, [local], [remote], []),
    ).toEqual({ kind: "session", id: "remote" });
  },
);
it.each(["Mac · #3 · PR #22", "#3 · PR #22"])("resolves %s in the epic repository", (detail) => {
  expect(drainDestination({ ...drain, reason: "error", detail }, [], [], [])).toEqual({
    kind: "review",
    child: 3,
    pr: 22,
  });
});

const routes: [string, DrainDestination][] = [
  ["orphaned_claims", { kind: "claims" }],
  ["claim_check_failed", { kind: "claims" }],
  ["epic_claim_orphaned", { kind: "claims", issue: 9 }],
  ...[
    "epic_base_unavailable",
    "epic_base_stale",
    "epic_base_conflict",
    "epic_predecessor_unlanded",
    "epic_unreadable",
  ].map((r): [string, DrainDestination] => [r, { kind: "backlog", epic: 4 }]),
  ["usage", { kind: "repo", repoPath: drain.repoPath, section: "start", field: "usageCeilingPct" }],
  [
    "config_refresh_failed",
    { kind: "repo", repoPath: drain.repoPath, section: "autonomy", field: "leitrechner" },
  ],
  ["credits", { kind: "settings", tab: "session" }],
  ...[
    "machine_offline",
    "machine_unfit",
    "no_suitable_machine",
    "machine_stacked",
    "remote_leitrechner",
    "leitrechner_unreachable",
  ].map((r): [string, DrainDestination] => [r, { kind: "settings", tab: "machines" }]),
  ...[
    "sandbox_interactive",
    "sandbox_provider_unconfined",
    "sandbox_backend_unavailable",
    "sandbox_egress_unavailable",
    "memory_pressure",
  ].map((r): [string, DrainDestination] => [r, { kind: "settings", tab: "diagnose" }]),
  ...["unknown", "bootstrap_incomplete", "blocked"].map((r): [string, DrainDestination] => [
    r,
    { kind: "backlog" },
  ]),
];
it.each(routes)("routes %s", (reason, expected) => {
  expect(drainDestination({ ...drain, reason, detail: "9" }, [], [], [])).toEqual(expected);
});

it("resolves a target repository only when the checkout is unambiguous", () => {
  const d = { ...drain, reason: "target_repo_drain_off", detail: "org/app" };
  const a = {
    name: "app",
    display: "app",
    path: "/a/app",
    realPath: "/a/app",
    remoteSlug: "org/app",
  };
  expect(drainDestination(d, [], [], [a])).toEqual({
    kind: "repo",
    repoPath: a.path,
    section: "start",
    field: "autoDrainEnabled",
  });
  expect(drainDestination(d, [], [], [a, { ...a, path: "/b/app", realPath: "/b/app" }])).toEqual({
    kind: "backlog",
  });
});
