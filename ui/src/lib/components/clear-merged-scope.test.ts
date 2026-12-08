import { describe, it, expect } from "vitest";
import { probeCaution, scopeClearMerged, scopedClearIds, sumLeftovers } from "./clear-merged-scope";
import {
  inRepoFilter,
  reduceRemoteSessions,
  repoResolver,
  reportedRepo,
} from "#lib/remote-sessions.js";
import type { Session } from "../types";

const s = (id: string, repoPath: string) => ({ id, repoPath }) as Session;

const hunde1 = s("h1", "/p/hunde-frontend");
const hunde2 = s("h2", "/p/hunde-frontend");
const shep1 = s("s1", "/p/shepherd");
const shep2 = s("s2", "/p/shepherd");
const bar1 = s("b1", "/p/BarTab");
const all = [hunde1, shep1, bar1, hunde2, shep2];

describe("scopeClearMerged", () => {
  it("targets every merged session when the herd is unfiltered", () => {
    expect(scopeClearMerged(all, new Set(), [], reportedRepo)).toEqual({
      inside: all,
      outside: [],
      outsideRepos: [],
    });
  });

  it("splits the merged sessions along the repo filter, keeping order", () => {
    const scope = scopeClearMerged(all, new Set(["/p/hunde-frontend"]), [], reportedRepo);
    expect(scope.inside).toEqual([hunde1, hunde2]);
    expect(scope.outside).toEqual([shep1, bar1, shep2]);
  });

  it("counts the hidden sessions per repo, largest first", () => {
    const scope = scopeClearMerged(all, new Set(["/p/hunde-frontend"]), [], reportedRepo);
    expect(scope.outsideRepos).toEqual([
      { name: "shepherd", count: 2 },
      { name: "BarTab", count: 1 },
    ]);
  });

  it("treats every repo of a multi-repo filter as inside", () => {
    const scope = scopeClearMerged(
      all,
      new Set(["/p/hunde-frontend", "/p/BarTab"]),
      [],
      reportedRepo,
    );
    expect(scope.inside).toEqual([hunde1, bar1, hunde2]);
    expect(scope.outsideRepos).toEqual([{ name: "shepherd", count: 2 }]);
  });
});

// Sessions mirrored from a connected machine (#2765): their checkout lives under another path, so
// the herd keeps them under a repo filter by project slug (`inRepoFilter`) — the dialog must too.
const HOST = { instanceId: "m1", name: "macbook", platform: "macos" };
const mirrored = (id: string, repoPath: string, remoteSlug?: string) =>
  ({ id, repoPath, host: HOST, ...(remoteSlug ? { remoteSlug } : {}) }) as Session;
const mac1 = mirrored("m1", "/Users/x/shepherd-main", "Erwins-Enkel/Shepherd");
const mac2 = mirrored("m2", "/Users/x/shepherd-main", "erwins-enkel/shepherd");
const macOther = mirrored("m3", "/Users/x/manufare-portal", "erwins-enkel/manufare-portal");
const macNoSlug = mirrored("m4", "/Users/x/scratch");
const repos = [
  { path: "/p/shepherd", realPath: "/p/shepherd", remoteSlug: "erwins-enkel/shepherd" },
  { path: "/p/BarTab", realPath: "/p/BarTab" },
];

// #4426: the default batch archives sessions and removes their worktrees, so a mirrored session is
// in it only by the repository its machine REPORTED — never by a host the view inferred.
describe("scopeClearMerged by reported identity (#4426)", () => {
  const gh = {
    path: "/p/app",
    realPath: "/p/app",
    remoteSlug: "acme/app",
    remoteHost: "github.com",
  };
  const reported = (id: string, host?: string) =>
    ({
      ...mirrored(id, "/Users/x/app", "acme/app"),
      ...(host ? { remoteHost: host } : {}),
    }) as Session;
  const onGh = reported("gh", "github.com");
  const onGx = reported("gx", "git.example.com");
  const older = reported("old");
  const filter = new Set(["/p/app"]);

  it("keeps a host-less session out of a host-qualified batch, even with one known host", () => {
    const resolve = repoResolver([gh], [older]);
    // The herd shows it under the chip by inference…
    expect(inRepoFilter([older], filter, [gh], resolve)).toEqual([older]);
    // …but the default batch leaves it outside.
    const scope = scopeClearMerged([older], filter, [gh], resolve);
    expect(scope.inside).toEqual([]);
    expect(scope.outside).toEqual([older]);
  });

  it("keeps it outside with two known hosts too, and a reported github.com session inside", () => {
    const resolve = repoResolver([gh], [onGh, onGx, older]);
    const scope = scopeClearMerged([onGh, onGx, older], filter, [gh], resolve);
    expect(scope.inside).toEqual([onGh]);
    expect(scope.outside).toEqual([onGx, older]);
  });

  it("puts a host-less session inside a host-less chip's batch", () => {
    const scope = scopeClearMerged(
      [older, onGh],
      new Set(["project:acme/app"]),
      [gh],
      reportedRepo,
    );
    expect(scope.inside).toEqual([older]);
  });

  it("drops a session whose host was withdrawn by a frame", () => {
    expect(scopeClearMerged([onGh], filter, [gh], reportedRepo).inside).toEqual([onGh]);
    const after = reduceRemoteSessions([onGh], {
      event: "session:status",
      data: {
        id: "gh",
        status: "done",
        repoPath: "/Users/x/app",
        remoteSlug: "acme/app",
        host: HOST,
      },
    })!;
    expect(scopeClearMerged(after, filter, [gh], reportedRepo).inside).toEqual([]);
  });

  it("re-checks a batch on the current rows before a request or a retry", () => {
    const rows = new Map<string, Session>([
      ["gh", onGh],
      ["kept", reported("kept", "github.com")],
    ]);
    const rowOf = (id: string) => rows.get(id);
    const resolve = repoResolver([gh], [...rows.values()]);
    expect(scopedClearIds(["gh", "kept", "gone"], filter, rowOf, [gh], resolve)).toEqual([
      "gh",
      "kept",
    ]);
    rows.set("gh", reported("gh"));
    expect(scopedClearIds(["gh", "kept"], filter, rowOf, [gh], resolve)).toEqual(["kept"]);
  });
});

describe("scopeClearMerged with sessions on connected machines", () => {
  it("keeps a mirrored session of the filtered project inside, as the herd shows it", () => {
    const scope = scopeClearMerged(
      [hunde1, mac1, macOther, mac2, macNoSlug],
      new Set(["/p/shepherd"]),
      repos,
      reportedRepo,
    );
    expect(scope.inside).toEqual([mac1, mac2]);
    expect(scope.outside).toEqual([hunde1, macOther, macNoSlug]);
  });

  it("keeps a local session matched by its path, never by a slug", () => {
    const scope = scopeClearMerged(
      [shep1, mac1, bar1],
      new Set(["/p/shepherd"]),
      repos,
      reportedRepo,
    );
    expect(scope.inside).toEqual([shep1, mac1]);
    expect(scope.outside).toEqual([bar1]);
  });

  it("keeps no mirrored session when the filtered repo has no known slug", () => {
    const scope = scopeClearMerged([bar1, mac1], new Set(["/p/BarTab"]), repos, reportedRepo);
    expect(scope.inside).toEqual([bar1]);
    expect(scope.outside).toEqual([mac1]);
  });

  it("targets every machine's merged sessions when the herd is unfiltered", () => {
    const sessions = [shep1, mac1, macNoSlug];
    expect(scopeClearMerged(sessions, new Set(), repos, reportedRepo).inside).toEqual(sessions);
  });

  it("counts the hidden sessions per project, naming it after this host's checkout", () => {
    const scope = scopeClearMerged(
      [bar1, shep1, mac1, macOther, shep2, mac2, macNoSlug, hunde1],
      new Set(["/p/BarTab"]),
      repos,
      reportedRepo,
    );
    expect(scope.outsideRepos).toEqual([
      { name: "shepherd", count: 4 },
      { name: "manufare-portal", count: 1 },
      { name: "scratch", count: 1 },
      { name: "hunde-frontend", count: 1 },
    ]);
  });
});

describe("sumLeftovers", () => {
  it("totals the leftovers of just the given sessions, missing ids as zero", () => {
    expect(sumLeftovers([hunde1, shep1, bar1], { h1: 2, s1: 3, h2: 7 })).toBe(5);
  });
});

describe("probeCaution", () => {
  const on = (id: string, instanceId: string, name: string) =>
    ({ id, repoPath: "/r", host: { instanceId, name, platform: "darwin" } }) as Session;
  const local = s("l1", "/p/shepherd");
  const mac1 = on("m1", "i-mac", "macbook");
  const mac2 = on("m2", "i-mac", "macbook");
  const studio = on("st", "i-studio", "studio");

  it("names nothing when every part can probe", () => {
    const probes = { here: false, machines: new Set<string>() };
    expect(probeCaution([local, mac1], probes)).toEqual({ here: false, machines: [] });
  });

  it("names only the blind machines whose sessions the batch holds", () => {
    const probes = { here: false, machines: new Set(["i-mac"]) };
    expect(probeCaution([local, studio], probes)).toEqual({ here: false, machines: [] });
    expect(probeCaution([local, mac1, studio, mac2], probes)).toEqual({
      here: false,
      machines: ["macbook"],
    });
  });

  it("flags this host only for a batch with a local session", () => {
    const probes = { here: true, machines: new Set<string>() };
    expect(probeCaution([mac1], probes)).toEqual({ here: false, machines: [] });
    expect(probeCaution([mac1, local], probes)).toEqual({ here: true, machines: [] });
  });

  it("drops what another caution already named", () => {
    const probes = { here: true, machines: new Set(["i-mac", "i-studio"]) };
    expect(
      probeCaution([local, mac1, studio], probes, { here: true, machines: ["macbook"] }),
    ).toEqual({ here: false, machines: ["studio"] });
  });
});
