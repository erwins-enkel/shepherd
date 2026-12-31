import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  APP_INPUTS,
  appChanges,
  lastUpload,
  MESSAGES,
  missingNotes,
  newNotes,
  noteProblems,
  notesText,
  publish,
  readableCommit,
  signIn,
  type Build,
} from "../scripts/android-play";

const log = spyOn(console, "log").mockImplementation(() => {});
const errors = spyOn(console, "error").mockImplementation(() => {});
afterAll(() => {
  log.mockRestore();
  errors.mockRestore();
});

// ── Google Play ─────────────────────────────────────────────────────────────

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ACCOUNT = Buffer.from(
  JSON.stringify({ client_email: "ci@example.iam.gserviceaccount.com", private_key: PEM }),
).toString("base64");
const TOKEN = "secret-access-token";

/** A stand-in for Google Play. `fail` answers a call with an error instead. */
function fakePlay(options: {
  tracks?: unknown[];
  readsCode?: number;
  fail?: (call: string, body: string) => string | undefined;
}) {
  const calls: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/token") return Response.json({ access_token: TOKEN });
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`)
        return new Response("no", { status: 401 });
      const path = url.pathname.replace(
        "/androidpublisher/v3/applications/run.shepherd.android/edits",
        "",
      );
      const call = `${req.method} ${path}${url.search}`;
      const body = await req.text();
      calls.push(call);
      const error = options.fail?.(call, body);
      if (error) return new Response(error, { status: 400 });
      if (req.method === "PUT") bodies.push(JSON.parse(body));
      if (call === "POST ") return Response.json({ id: "e1" });
      if (call === "GET /e1/tracks") return Response.json({ tracks: options.tracks ?? [INTERNAL] });
      if (path === "/upload/e1/bundles")
        return Response.json({ versionCode: options.readsCode ?? 200 });
      return Response.json({});
    },
  });
  const origin = `http://localhost:${server.port}`;
  return {
    calls,
    bodies,
    hosts: { api: origin, token: `${origin}/token` },
    [Symbol.dispose]: () => void server.stop(true),
  };
}

const COMMIT = "0123456789ab";
const INTERNAL = {
  track: "internal",
  releases: [{ name: `0.1.0+${COMMIT}`, versionCodes: ["100"], status: "completed" }],
};
const BUILD: Build = {
  number: 200,
  name: "0.1.0+ffffffffffff",
  bundle: new Uint8Array([1, 2, 3]),
  notes: [
    { language: "en-US", text: "New" },
    { language: "de-DE", text: "Neu" },
  ],
};
const COMMIT_CALL = "POST /e1:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW";

describe("publish", () => {
  test("uploads, sets the internal test with both languages, then commits", async () => {
    using play = fakePlay({});
    await publish(await signIn(ACCOUNT, play.hosts), BUILD);
    expect(play.calls).toEqual([
      "POST ",
      "GET /e1/tracks",
      "POST /upload/e1/bundles?uploadType=media",
      "PUT /e1/tracks/internal",
      COMMIT_CALL,
    ]);
    expect(play.bodies).toEqual([
      {
        track: "internal",
        releases: [
          {
            name: BUILD.name,
            versionCodes: ["200"],
            status: "completed",
            releaseNotes: BUILD.notes,
          },
        ],
      },
    ]);
  });

  test("knows the internal test as qa too", async () => {
    using play = fakePlay({ tracks: [{ track: "qa" }] });
    await publish(await signIn(ACCOUNT, play.hosts), BUILD);
    expect(play.calls).toContain("PUT /e1/tracks/qa");
  });

  test.each([
    ["the same number", ["200"]],
    ["a higher number", ["201"]],
  ])("refuses when another track has %s", async (_, versionCodes) => {
    using play = fakePlay({
      tracks: [INTERNAL, { track: "beta", releases: [{ versionCodes, status: "draft" }] }],
    });
    const call = await signIn(ACCOUNT, play.hosts);
    await expect(publish(call, BUILD)).rejects.toThrow("not higher");
    expect(play.calls).toEqual(["POST ", "GET /e1/tracks", "DELETE /e1"]);
  });

  test("refuses a bundle with another number inside", async () => {
    using play = fakePlay({ readsCode: 1 });
    const call = await signIn(ACCOUNT, play.hosts);
    await expect(publish(call, BUILD)).rejects.toThrow("reads build 1");
    expect(play.calls.at(-1)).toBe("DELETE /e1");
  });

  test("refuses without an internal test", async () => {
    using play = fakePlay({ tracks: [{ track: "production" }] });
    const call = await signIn(ACCOUNT, play.hosts);
    await expect(publish(call, BUILD)).rejects.toThrow("no internal test, only: production");
  });

  test.each(["POST /upload", "PUT /e1", "POST /e1:commit"])(
    "a refused %s rejects and leaves no edit",
    async (failing) => {
      using play = fakePlay({ fail: (c) => (c.startsWith(failing) ? "refused" : undefined) });
      const call = await signIn(ACCOUNT, play.hosts);
      await expect(publish(call, BUILD)).rejects.toThrow("400 refused");
      expect(play.calls.at(-1)).toBe("DELETE /e1");
    },
  );

  test("where Google only takes drafts: leaves a draft, keeps the testers' build, and still fails", async () => {
    using play = fakePlay({
      fail: (call, body) =>
        call.startsWith("PUT") && body.includes('"status":"completed","releaseNotes"')
          ? "Only releases with status draft may be created on draft app."
          : undefined,
    });
    const call = await signIn(ACCOUNT, play.hosts);
    await expect(publish(call, BUILD)).rejects.toThrow("only a draft");
    expect(play.calls.at(-1)).toBe(COMMIT_CALL);
    const [track] = play.bodies as { releases: { status: string; versionCodes: string[] }[] }[];
    expect(track!.releases.map((r) => [r.status, r.versionCodes[0]])).toEqual([
      ["draft", "200"],
      ["completed", "100"],
    ]);
  });
});

test("errors and logs hold neither the token nor the key", async () => {
  using play = fakePlay({ fail: (call) => (call.startsWith("PUT") ? "refused" : undefined) });
  const call = await signIn(ACCOUNT, play.hosts);
  const error = await publish(call, BUILD).catch((e: Error) => `${e.message}${e.stack}`);
  const broken = await signIn(Buffer.from(PEM).toString("base64"), play.hosts).catch(
    (e: Error) => `${e.message}${e.stack}${String(e.cause)}`,
  );
  const said = [error, broken, ...log.mock.calls.flat(), ...errors.mock.calls.flat()].join("\n");
  expect(said).toContain("refused");
  expect(said).toContain("PLAY_SERVICE_ACCOUNT is not");
  expect(said).not.toContain(TOKEN);
  expect(said).not.toContain(PEM.split("\n")[1]!);
  expect(said).not.toContain("PRIVATE KEY");
});

describe("lastUpload", () => {
  const read = async (tracks: unknown[]) => {
    using play = fakePlay({ tracks });
    const last = await lastUpload(await signIn(ACCOUNT, play.hosts));
    expect(play.calls.at(-1)).toBe("DELETE /e1");
    return last;
  };

  test("is the newest completed release, not a draft", async () => {
    const releases = [
      { name: "0.1.0+aaaaaaaaaaaa", versionCodes: ["90"], status: "completed" },
      { name: "0.1.0+bbbbbbbbbbbb", versionCodes: ["110"], status: "draft" },
      ...INTERNAL.releases,
    ];
    expect(await read([{ track: "internal", releases }])).toEqual({
      name: `0.1.0+${COMMIT}`,
      commit: COMMIT,
    });
  });

  test("is null before the first release, and has no commit under a name typed by hand", async () => {
    expect(await read([{ track: "internal" }])).toBeNull();
    const releases = [{ name: "First test", versionCodes: ["1"], status: "completed" }];
    expect(await read([{ track: "internal", releases }])).toEqual({
      name: "First test",
      commit: null,
    });
  });
});

// ── Git ─────────────────────────────────────────────────────────────────────

let root: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd: root,
    encoding: "utf8",
  }).trim();

let clock = 0;
/** Writes the files, commits, and returns the commit's short name as the version name has it. */
function commit(files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "c", "--date", `${1_700_000_000 + ++clock} +0000`);
  return git("rev-parse", "--short=12", "HEAD");
}

const note = (en: string, de = `${en} (de)`) => JSON.stringify({ en, de });
const texts = (used: string, unused = "x") => JSON.stringify({ used, unused });
const APP = "android/app/src/main/App.kt";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "android-play-"));
  git("init", "-q", "-b", "main");
  commit({
    [APP]: "R.string.used",
    "contracts/openapi.kotlin.yaml": "a",
    "ui/messages/en.json": texts("Hello"),
    "ui/messages/de.json": texts("Hallo"),
    "android/release-notes/first.json": note("First"),
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("appChanges", () => {
  test.each([
    ["app source", APP, "R.string.used // 2"],
    ["Gradle", "android/gradle/libs.versions.toml", "a"],
    ["contract", "contracts/openapi.kotlin.yaml", "b"],
  ])("%s counts", (_, path, text) => {
    const since = git("rev-parse", "HEAD");
    commit({ [path]: text });
    expect(appChanges(root, since)).toEqual([path]);
  });

  test("a text counts only when the app uses it", () => {
    const since = git("rev-parse", "HEAD");
    commit({ "ui/messages/de.json": texts("Hallo", "y") });
    expect(appChanges(root, since)).toEqual([]);
    commit({ "ui/messages/de.json": texts("Moin", "y") });
    expect(appChanges(root, since)).toEqual(["ui/messages/de.json: used"]);
  });

  test("tests, Markdown, parity, notes and everything outside the app don't count", () => {
    const since = git("rev-parse", "HEAD");
    commit({
      "android/app/src/test/T.kt": "R.string.unused",
      "android/README.md": "a",
      "android/parity/app.json": "{}",
      "android/release-notes/second.json": note("Second"),
      "src/index.ts": "a",
      "ui/messages/en.json": texts("Hello", "changed"),
    });
    expect(appChanges(root, since)).toEqual([]);
  });

  test("a rebased or squashed history with the same app is no change", () => {
    commit({ [APP]: "R.string.used // epic" });
    const uploaded = git("rev-parse", "HEAD");
    git("reset", "-q", "--hard", "HEAD~1");
    commit({ "src/index.ts": "main moved" });
    commit({ [APP]: "R.string.used // epic" });
    expect(appChanges(root, uploaded)).toEqual([]);
  });
});

describe("readableCommit", () => {
  test("a commit here needs no fetch; a missing one is fetched", () => {
    const here = git("rev-parse", "--short=12", "HEAD");
    const never = () => {
      throw new Error("fetched");
    };
    expect(readableCommit(root, here, never)).toBe(here);
    let made = "";
    const later = commit({ "src/a.ts": "a" });
    const bundle = join(root, "later.bundle");
    git("bundle", "create", "-q", bundle, "HEAD");
    git("reset", "-q", "--hard", "HEAD~1");
    git("reflog", "expire", "--expire=now", "--all");
    git("update-ref", "-d", "ORIG_HEAD");
    git("prune", "--expire=now");
    expect(
      readableCommit(root, later, (_, short) => {
        made = short;
        git("fetch", "-q", bundle, "HEAD");
      }),
    ).toBe(later);
    expect(made).toBe(later);
  });

  test("unknown or unreachable is null, with a warning", () => {
    log.mockClear();
    expect(readableCommit(root, null)).toBeNull();
    expect(
      readableCommit(root, "ffffffffffff", () => {
        throw new Error("404");
      }),
    ).toBeNull();
    expect(log.mock.calls.flat().filter((l) => String(l).startsWith("::warning::"))).toHaveLength(
      2,
    );
  });
});

describe("release notes", () => {
  test("are the files added since the last upload, newest first", () => {
    const since = git("rev-parse", "HEAD");
    commit({ "android/release-notes/b.json": note("Second") });
    commit({ "android/release-notes/a.json": note("Third") });
    expect(newNotes(root, since).map((n) => n.en)).toEqual(["Third", "Second"]);
    expect(newNotes(root, null).map((n) => n.en)).toEqual(["Third", "Second", "First"]);
    expect(notesText(newNotes(root, since), "de")).toBe("Neu:\n• Third (de)\n• Second (de)");
  });

  test("don't repeat after a rebase", () => {
    commit({ "android/release-notes/b.json": note("Second") });
    const uploaded = git("rev-parse", "HEAD");
    git("reset", "-q", "--hard", "HEAD~1");
    commit({ "src/index.ts": "main moved" });
    commit({ "android/release-notes/b.json": note("Second") });
    commit({ "android/release-notes/c.json": note("Third") });
    expect(newNotes(root, uploaded).map((n) => n.en)).toEqual(["Third"]);
  });

  test("stay within Google's limit by whole lines", () => {
    const line = "ä".repeat(110);
    const text = notesText(
      Array.from({ length: 9 }, () => ({ en: line, de: line })),
      "en",
    );
    expect([...text].length).toBeLessThanOrEqual(500);
    expect(text.split("\n")).toEqual(["New:", ...Array.from({ length: 4 }, () => `• ${line}`)]);
  });

  test("say so in both languages when there is nothing new to tell", () => {
    expect(notesText([], "en")).toBe("Updated components and texts.");
    expect(notesText([], "de")).toBe("Aktualisierte Bausteine und Texte.");
  });

  test.each([
    ["not JSON", "{", "valid JSON"],
    ["a list", "null", "not an object"],
    ["a missing language", '{"en":"a"}', 'no "de"'],
    ["an unknown field", '{"en":"a","de":"b","fr":"c"}', 'field "fr"'],
    ["a long text", JSON.stringify({ en: "a".repeat(111), de: "b" }), "1 characters too long"],
    ["two lines", JSON.stringify({ en: "a\nb", de: "b" }), "line break"],
  ])("refuse %s", (_, text, problem) => {
    expect(noteProblems(text).join()).toContain(problem);
  });
});

describe("missingNotes", () => {
  test("a feat, fix or perf that changes the app needs a note", () => {
    const base = git("rev-parse", "HEAD");
    commit({ [APP]: "R.string.used // 2" });
    for (const title of ["feat(android): x", "fix: x", "perf!: x"])
      expect(missingNotes(root, base, title).join()).toContain("Add android/release-notes/");
    expect(missingNotes(root, base, "refactor(android): x")).toEqual([]);
    commit({ "android/release-notes/b.json": note("Second") });
    expect(missingNotes(root, base, "feat(android): x")).toEqual([]);
  });

  test("other changes need none, but a broken note always fails", () => {
    const base = git("rev-parse", "HEAD");
    commit({ "android/app/src/test/T.kt": "a" });
    expect(missingNotes(root, base, "fix: x")).toEqual([]);
    commit({ "android/release-notes/b.json": "{" });
    expect(missingNotes(root, base, "chore: x")).toEqual([
      "android/release-notes/b.json is not valid JSON",
    ]);
  });
});

// ── The workflow ────────────────────────────────────────────────────────────

test("the workflow starts for the app's inputs on exactly one epic branch and never stops an upload", () => {
  const file = join(import.meta.dir, "../.github/workflows/android-play.yml");
  const { on, jobs } = Bun.YAML.parse(readFileSync(file, "utf8")) as {
    on: { push: { branches: string[]; paths: string[] } };
    jobs: Record<string, { concurrency: { "cancel-in-progress": boolean } }>;
  };
  expect(on.push.paths).toEqual([...MESSAGES, ...APP_INPUTS]);
  expect(on.push.branches).toEqual(["epic/4800-epic-shepherd-for-android-native-app-cha"]);
  expect(jobs.build!.concurrency["cancel-in-progress"]).toBe(true);
  expect(jobs.upload!.concurrency["cancel-in-progress"]).toBe(false);
});
