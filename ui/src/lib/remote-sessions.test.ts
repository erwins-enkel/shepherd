import { describe, expect, test } from "vitest";
import {
  byMachine,
  checkoutRepo,
  inRepoFilter,
  lastKnownLabel,
  machineColorVar,
  machineDisplayNames,
  machineHeavySlot,
  connectedMachineReads,
  mirroredBlockChange,
  mirroredNeedsYou,
  mirroredPreviewChange,
  mirroredReviewFeedbackChange,
  platformName,
  projectFilterKey,
  projectKeyRepo,
  projectKeySlug,
  qualifiedDesig,
  reduceRemoteSessions,
  remoteActionMessage,
  remoteBlocksReadKey,
  repoResolver,
  reportedRepo,
} from "./remote-sessions";
import { m } from "#lib/paraglide/messages.js";
import { slotFor } from "./session-pulse";
import type { BlockReason, HeavySlotSnapshot, Session } from "./types";

const HOST = { instanceId: "m1", name: "MacBook", platform: "macos" };
const LIVE = { state: "connected" as const, since: 1 };
const s = (id: string, over: Partial<Session> = {}) =>
  ({ id, desig: "TASK-07", status: "running", host: HOST, connection: LIVE, ...over }) as Session;
/** A host-less project key, as a machine on an older release names its project. */
const pk = (slug: string) => projectFilterKey({ host: null, slug });

describe("remote sessions (#2762)", () => {
  test("a mirrored label names its machine, a local one stays bare", () => {
    expect(qualifiedDesig({ desig: "TASK-07", host: HOST })).toBe("MacBook · TASK-07");
    expect(qualifiedDesig({ desig: "TASK-07" })).toBe("TASK-07");
    const other = { ...HOST, instanceId: "m2", name: "MacBook (1c7f)" };
    expect(qualifiedDesig({ desig: "TASK-07", host: other })).not.toBe(
      qualifiedDesig({ desig: "TASK-07", host: HOST }),
    );
  });

  test("platforms read as proper names, unknown ones pass through", () => {
    expect(platformName("macos")).toBe("macOS");
    expect(platformName("linux")).toBe("Linux");
    expect(platformName("freebsd")).toBe("freebsd");
  });

  test("the last-known time is a clock time today and carries the date before", () => {
    const now = new Date(2026, 9, 11, 18, 0).getTime();
    const today = lastKnownLabel(new Date(2026, 9, 11, 14, 32).getTime(), now);
    expect(today).toContain("32");
    const earlier = lastKnownLabel(new Date(2026, 9, 9, 14, 32).getTime(), now);
    expect(earlier).not.toBe(today);
    expect(earlier.length).toBeGreaterThan(today.length);
  });

  test("a machine's preview frames name the session, never pass on its port (#2767)", () => {
    const frame = { id: "a", previewPort: 4100, host: HOST, connection: LIVE };
    expect(mirroredPreviewChange({ event: "session:preview", data: frame })).toBe("a");
    expect(
      mirroredPreviewChange({
        event: "session:preview-serve",
        data: { id: "a", serve: "ok", host: HOST },
      }),
    ).toBe("a");
    // A local frame and any other mirrored frame are not preview changes of a machine.
    expect(
      mirroredPreviewChange({ event: "session:preview", data: { id: "l", previewPort: 1 } }),
    ).toBeNull();
    expect(mirroredPreviewChange({ event: "session:status", data: s("a") })).toBeNull();
  });

  test("a machine's block frames name the session and its reason, null once cleared", () => {
    const block: BlockReason = { shape: "menu", options: [], tail: [] };
    const frame = { id: "a", host: HOST, connection: LIVE };
    expect(mirroredBlockChange({ event: "session:block", data: { ...frame, block } })).toEqual({
      id: "a",
      block,
    });
    expect(
      mirroredBlockChange({ event: "session:block", data: { ...frame, block: null } }),
    ).toEqual({ id: "a", block: null });
    expect(mirroredBlockChange({ event: "session:block", data: { id: "l", block } })).toBeNull();
    expect(mirroredBlockChange({ event: "session:status", data: { ...frame, block } })).toBeNull();
  });

  test("a machine's review feedback frames name the session's full pending list (#4139)", () => {
    const frame = { id: "a", host: HOST, connection: LIVE };
    const pending = [{ id: "rc:1" }];
    expect(
      mirroredReviewFeedbackChange({
        event: "session:review-feedback",
        data: { ...frame, pending, autoPaused: true },
      }),
    ).toEqual({ id: "a", pending, autoPaused: true });
    expect(mirroredReviewFeedbackChange({ event: "session:review-feedback", data: frame })).toEqual(
      { id: "a", pending: [], autoPaused: false },
    );
    expect(
      mirroredReviewFeedbackChange({
        event: "session:review-feedback",
        data: { id: "l", pending, autoPaused: false },
      }),
    ).toBeNull();
    expect(mirroredReviewFeedbackChange({ event: "session:status", data: frame })).toBeNull();
  });

  test("each connected machine is read once per connection and per reopened page socket", () => {
    const other = { instanceId: "m2", name: "Studio", platform: "linux" };
    const down = { state: "disconnected" as const, since: 5 };
    const reads = connectedMachineReads(
      [
        s("a"),
        s("b"),
        s("c", { host: other }),
        s("d", { host: { ...other, instanceId: "m3" }, connection: down }),
        { id: "l" } as Session,
      ],
      1,
    );
    expect(reads.map((r) => r.instanceId)).toEqual(["m1", "m2"]);
    expect(connectedMachineReads([s("a")], 2)[0]!.key).not.toBe(reads[0]!.key);
    expect(
      connectedMachineReads([s("a", { connection: { state: "connected", since: 2 } })], 1)[0]!.key,
    ).not.toBe(reads[0]!.key);
    expect(connectedMachineReads([s("b", { status: "idle" })], 1)[0]!.key).toBe(reads[0]!.key);
  });

  test("a machine's block reasons are re-read per connection and per reopened page socket", () => {
    const key = remoteBlocksReadKey(s("a"), 1);
    expect(key).not.toBeNull();
    // A status frame: a fresh session object, same machine and connection — no re-read.
    expect(remoteBlocksReadKey(s("a", { status: "blocked" }), 1)).toBe(key);
    // Another session on the same machine shares its snapshot.
    expect(remoteBlocksReadKey(s("b"), 1)).toBe(key);
    // The page's socket reopened: frames may have been missed.
    expect(remoteBlocksReadKey(s("a"), 2)).not.toBe(key);
    // The machine reconnected, or another machine is selected.
    expect(
      remoteBlocksReadKey(s("a", { connection: { state: "connected", since: 2 } }), 1),
    ).not.toBe(key);
    const other = { instanceId: "m2", name: "Studio", platform: "linux" };
    expect(remoteBlocksReadKey(s("c", { host: other }), 1)).not.toBe(key);
    // Nothing to read: no mirrored session, or its machine is not connected.
    expect(remoteBlocksReadKey(null, 1)).toBeNull();
    expect(remoteBlocksReadKey(s("a", { host: undefined }), 1)).toBeNull();
    expect(
      remoteBlocksReadKey(s("a", { connection: { state: "disconnected", since: 2 } }), 1),
    ).toBeNull();
  });

  test("frames without host are left to the local store", () => {
    expect(reduceRemoteSessions([], { event: "session:new", data: { id: "l" } })).toBeNull();
    expect(reduceRemoteSessions([], { event: "usage:limits", data: { host: HOST } })).toBeNull();
  });

  test("a new frame for a known mirrored session replaces it in place", () => {
    const list = [s("a"), s("b")];
    const next = reduceRemoteSessions(list, { event: "session:new", data: s("a", { name: "n" }) });
    expect(next?.map((x) => [x.id, x.name])).toEqual([
      ["a", "n"],
      ["b", undefined],
    ]);
  });

  test("a machine's PR state frame lands on its session (#3055)", () => {
    const git = { state: "open", checks: "success", deployConfigured: false } as const;
    const next = reduceRemoteSessions([s("a"), s("b")], {
      event: "session:git",
      data: { id: "a", git, host: HOST, connection: LIVE },
    });
    expect(next?.map((x) => [x.id, x.git])).toEqual([
      ["a", git],
      ["b", undefined],
    ]);
  });

  test("a machine's artifacts frame sets only the list on its session (#3875)", () => {
    const artifacts = [
      {
        url: "https://claude.ai/artifact/GEQx5QVP82WzdTBfcxx313",
        title: "Canvas",
        versions: 1,
        firstSeenAt: 1,
        updatedAt: 1,
        toolUseId: null,
      },
    ];
    const list = [s("a", { name: "kept" }), s("b")];
    const next = reduceRemoteSessions(list, {
      event: "session:artifacts",
      data: { id: "a", artifacts, host: HOST, connection: LIVE },
    });
    expect(next?.[0]).toEqual({ ...list[0], artifacts });
    expect(next?.[1]).toBe(list[1]);
    const junk = reduceRemoteSessions(list, {
      event: "session:artifacts",
      data: { id: "a", artifacts: "junk", host: HOST, connection: LIVE },
    });
    expect(junk).toBe(list);
  });

  test("a status for an unknown mirrored session is consumed without adding it", () => {
    const next = reduceRemoteSessions([], {
      event: "session:status",
      data: { id: "z", status: "idle", host: HOST, connection: LIVE },
    });
    expect(next).toEqual([]);
  });
});

describe("repo filter", () => {
  const repos = [
    {
      path: "/home/moe/projects/shepherd",
      realPath: "/home/moe/projects/shepherd",
      remoteSlug: "erwins-enkel/shepherd",
    },
    { path: "/home/moe/link/app", realPath: "/srv/app", remoteSlug: "Acme/App" },
    { path: "/home/moe/projects/scratch", realPath: "/home/moe/projects/scratch" },
  ];
  const mac = [
    s("a", { repoPath: "/Users/k/shepherd", remoteSlug: "erwins-enkel/shepherd" }),
    s("b", { repoPath: "/Users/k/app", remoteSlug: "acme/app" }),
    s("c", { repoPath: "/Users/k/scratch" }),
  ];
  const ids = (list: Session[]) => list.map((x) => x.id);
  type Item = { remoteSlug?: string; remoteHost?: string };
  /** `inRepoFilter` with the view's own resolver over these checkouts and items. */
  const keep = <T extends Item>(items: T[], filter: Set<string>, rs = repos) =>
    inRepoFilter(items, filter, rs, repoResolver(rs, items));

  test("no repo selected keeps every session", () => {
    expect(ids(keep(mac, new Set(), repos))).toEqual(["a", "b", "c"]);
  });

  test("a selected repo keeps the sessions of its project on other machines", () => {
    expect(ids(keep(mac, new Set(["/home/moe/projects/shepherd"]), repos))).toEqual(["a"]);
  });

  test("a repo selected by its realpath matches, whatever the case of the slugs", () => {
    expect(ids(keep(mac, new Set(["/srv/app"]), repos))).toEqual(["b"]);
  });

  test("a repo or a session without a slug never matches", () => {
    expect(ids(keep(mac, new Set(["/home/moe/projects/scratch"]), repos))).toEqual([]);
    expect(ids(keep(mac, new Set(["/unknown"]), repos))).toEqual([]);
  });

  test("a lightweight checkout keeps its project's sessions by its origin (originSlug)", () => {
    const light = [
      {
        path: "/home/moe/projects/light",
        realPath: "/home/moe/projects/light",
        originSlug: "acct/light",
      },
    ];
    const sessions = [...mac, s("e", { repoPath: "/Users/k/light", remoteSlug: "Acct/Light" })];
    expect(ids(keep(sessions, new Set(["/home/moe/projects/light"]), light))).toEqual(["e"]);
  });

  test("checkoutRepo names a checkout's project: remoteSlug first, else a lightweight origin", () => {
    expect(
      checkoutRepo({ remoteSlug: "a/b", originSlug: "c/d", remoteHost: "GitHub.com" }),
    ).toEqual({ host: "github.com", slug: "a/b" });
    expect(checkoutRepo({ originSlug: "c/d" })).toEqual({ host: null, slug: "c/d" });
    expect(checkoutRepo({})).toBeNull();
  });

  test("a project key keeps that project's sessions, whatever the case of the slugs", () => {
    expect(ids(keep(mac, new Set([pk("ACME/app")]), repos))).toEqual(["b"]);
    const other = [...mac, s("d", { repoPath: "/Users/k/murmur", remoteSlug: "kai/murmur" })];
    expect(ids(keep(other, new Set([pk("kai/murmur")]), repos))).toEqual(["d"]);
  });

  test("a project key and a selected repo combine", () => {
    const other = [...mac, s("d", { repoPath: "/Users/k/murmur", remoteSlug: "kai/murmur" })];
    const filter = new Set(["/home/moe/projects/shepherd", pk("kai/murmur")]);
    expect(ids(keep(other, filter, repos))).toEqual(["a", "d"]);
  });

  test("remote epics are kept by their project slug, like mirrored sessions", () => {
    const epics = [
      { parentIssueNumber: 1, remoteSlug: "Erwins-Enkel/Shepherd" },
      { parentIssueNumber: 2, remoteSlug: "acme/app" },
      { parentIssueNumber: 3 },
    ];
    const kept = keep(epics, new Set(["/home/moe/projects/shepherd"]), repos);
    expect(kept.map((e) => e.parentIssueNumber)).toEqual([1]);
    expect(keep(epics, new Set(), repos)).toHaveLength(3);
  });

  test("a project key names its slug, lower-cased; a path is no project key", () => {
    expect(pk("Kai/Murmur")).toBe("project:kai/murmur");
    expect(projectKeySlug(pk("Kai/Murmur"))).toBe("kai/murmur");
    expect(projectKeySlug("/home/moe/projects/murmur")).toBeNull();
  });
});

describe("forge host identity (#4426)", () => {
  const ids = (list: { id: string }[]) => list.map((x) => x.id);
  const gh = {
    path: "/p/app",
    realPath: "/p/app",
    remoteSlug: "acme/app",
    remoteHost: "github.com",
  };
  const onGh = s("gh", { remoteSlug: "acme/app", remoteHost: "github.com" });
  const onGx = s("gx", { remoteSlug: "Acme/App", remoteHost: "git.example.com" });
  const older = s("old", { remoteSlug: "acme/app" });

  test("a project key names host and slug; a key from before hosts names a host-less identity", () => {
    const key = projectFilterKey({ host: "git.example.com", slug: "Acme/App" });
    expect(key).toBe("project:git.example.com:acme/app");
    expect(projectKeyRepo(key)).toEqual({ host: "git.example.com", slug: "acme/app" });
    expect(projectKeyRepo("project:acme/app")).toEqual({ host: null, slug: "acme/app" });
    expect(projectKeyRepo("/p/app")).toBeNull();
    expect(projectFilterKey({ host: null, slug: "Acme/App" })).toBe("project:acme/app");
  });

  test("a missing host takes the slug's only known host; two known hosts or none leave it missing", () => {
    const sole = repoResolver([gh], [older]);
    expect(sole({ host: null, slug: "ACME/app" })).toEqual({
      host: "github.com",
      slug: "ACME/app",
    });
    expect(sole({ host: "git.example.com", slug: "acme/app" }).host).toBe("git.example.com");
    expect(repoResolver([gh], [onGx, older])({ host: null, slug: "acme/app" }).host).toBeNull();
    expect(repoResolver([], [older])({ host: null, slug: "acme/app" }).host).toBeNull();
  });

  test("a checkout keeps its own host's sessions, and a host-less one only while its host is sole", () => {
    const filter = new Set(["/p/app"]);
    const sole = [onGh, older];
    expect(ids(inRepoFilter(sole, filter, [gh], repoResolver([gh], sole)))).toEqual(["gh", "old"]);
    expect(ids(inRepoFilter(sole, filter, [gh], reportedRepo))).toEqual(["gh"]);
    const both = [onGh, onGx, older];
    expect(ids(inRepoFilter(both, filter, [gh], repoResolver([gh], both)))).toEqual(["gh"]);
  });

  test("a project key keeps exactly its identity", () => {
    const both = [onGh, onGx, older];
    const resolve = repoResolver([gh], both);
    const keepKey = (key: string) => ids(inRepoFilter(both, new Set([key]), [gh], resolve));
    expect(keepKey("project:git.example.com:acme/app")).toEqual(["gx"]);
    expect(keepKey("project:acme/app")).toEqual(["old"]);
  });

  test("a frame with repoPath replaces the held identity; one without leaves it", () => {
    const held = [s("a", { repoPath: "/r", remoteSlug: "acme/app", remoteHost: "github.com" })];
    const partial = reduceRemoteSessions(held, {
      event: "session:status",
      data: { id: "a", status: "idle", host: HOST, connection: LIVE },
    });
    expect(partial?.[0]).toMatchObject({ remoteSlug: "acme/app", remoteHost: "github.com" });
    const withdrawn = reduceRemoteSessions(held, {
      event: "session:status",
      data: {
        id: "a",
        status: "idle",
        repoPath: "/r",
        remoteSlug: "acme/app",
        host: HOST,
        connection: LIVE,
      },
    });
    expect(withdrawn?.[0]).toMatchObject({ status: "idle", remoteSlug: "acme/app" });
    expect(withdrawn?.[0]).not.toHaveProperty("remoteHost");
  });
});

describe("machine filter, names and colors (#3055)", () => {
  const STUDIO = { instanceId: "m2", name: "Studio", platform: "linux" };
  const machine = (instanceId: string, name: string, createdAt: number) => ({
    instanceId,
    name,
    createdAt,
  });

  test("the filter keeps everything, this Shepherd's own, or one machine's", () => {
    const local = { id: "l" } as Session;
    const items = [local, s("a"), s("b", { host: STUDIO })];
    expect(byMachine(items, "all").map((x) => x.id)).toEqual(["l", "a", "b"]);
    expect(byMachine(items, "local").map((x) => x.id)).toEqual(["l"]);
    expect(byMachine(items, "m2").map((x) => x.id)).toEqual(["b"]);
    expect(byMachine(items, "gone").map((x) => x.id)).toEqual([]);
  });

  test("names match the server's: a shared name gets the ID's first four characters", () => {
    const names = machineDisplayNames([
      machine("abcd1234", "Mac", 1),
      machine("ef015678", "Mac", 2),
      machine("m3", "Studio", 3),
    ]);
    expect([...names.values()]).toEqual(["Mac (abcd)", "Mac (ef01)", "Studio"]);
  });

  test("a machine keeps its color by connection order, whatever order the list comes in", () => {
    const list = [machine("m2", "B", 20), machine("m1", "A", 10), machine("m3", "C", 30)];
    expect(machineColorVar("m1", list)).toBe("var(--color-data-1)");
    expect(machineColorVar("m2", list)).toBe("var(--color-data-2)");
    expect(machineColorVar("m3", [...list].reverse())).toBe("var(--color-data-3)");
    const seven = Array.from({ length: 7 }, (_, i) => machine(`m${i}`, `M${i}`, i));
    expect(machineColorVar("m6", seven)).toBe("var(--color-data-1)");
    expect(machineColorVar("unknown", list)).toBeNull();
  });

  test("the jump reaches blocked sessions on live machines, longest unchanged first", () => {
    const DOWN = { state: "disconnected" as const, since: 1 };
    const ids = mirroredNeedsYou([
      s("late", { status: "blocked", updatedAt: 30 }),
      s("early", { status: "blocked", updatedAt: 10 }),
      s("idle", { status: "idle", updatedAt: 5 }),
      s("down", { status: "blocked", updatedAt: 1, connection: DOWN }),
      { id: "local", status: "blocked", updatedAt: 0 } as Session,
    ]);
    expect(ids).toEqual(["early", "late"]);
  });
});

describe("remoteActionMessage (#2765)", () => {
  const machine = "MacBook";
  test.each([
    ["machine_unreachable", m.remote_action_unreachable({ machine })],
    ["machine_timeout", m.remote_action_timeout({ machine })],
    ["machine_unauthorized", m.remote_action_unauthorized({ machine })],
    ["remote_unsupported", m.remote_action_unsupported({ machine })],
  ])("explains %s", (code, text) => {
    expect(remoteActionMessage({ code }, machine)).toBe(text);
  });

  test("leaves the machine's own answers and other failures to the caller", () => {
    expect(remoteActionMessage({ code: "in_progress" }, machine)).toBeNull();
    expect(remoteActionMessage(new Error("boom"), machine)).toBeNull();
    expect(remoteActionMessage(null, machine)).toBeNull();
  });
});

describe("a mirrored session's heavy-check slot", () => {
  const snap = (waiters: HeavySlotSnapshot["waiters"]): HeavySlotSnapshot => ({
    enabled: true,
    capacity: 1,
    holders: [],
    waiters,
    brake: { active: false, reason: null },
    pressure: {
      ramAvailableBytes: null,
      ramTotalBytes: null,
      swapUsedBytes: null,
      swapTotalBytes: null,
      memFullAvg10: null,
      memBrakeThreshold: null,
      cpuSomeAvg10: null,
    },
    memoryBySource: { agentsBytes: null, foreignBytes: null, foreignTop: [] },
    lastResults: [],
  });
  const queue = snap([{ sessionId: "s108", position: 3, reason: "slot" }]);
  const machine = (instanceId: string, heavySlot?: { stale: boolean } | null) => ({
    instanceId,
    heavySlot: heavySlot && { snapshot: queue, readAt: 1, stale: heavySlot.stale },
  });

  test("comes from the session's own machine while that machine is connected", () => {
    const machines = [machine("m2", { stale: false }), machine("m1", { stale: false })];
    expect(machineHeavySlot("m1", machines)).toBe(queue);
    expect(slotFor(machineHeavySlot("m1", machines), "s108", 0)).toEqual({
      kind: "waiting",
      position: 3,
      pressure: false,
    });
    // This host's own queue does not list the mirrored session.
    expect(slotFor(snap([]), "s108", 0)).toBeNull();
  });

  test("is absent for an unreachable, silent or unknown machine", () => {
    expect(machineHeavySlot("m1", [machine("m1", { stale: true })])).toBeNull();
    expect(machineHeavySlot("m1", [machine("m1", null)])).toBeNull();
    expect(machineHeavySlot("m1", [machine("m1")])).toBeNull();
    expect(machineHeavySlot("gone", [machine("m1", { stale: false })])).toBeNull();
  });
});
