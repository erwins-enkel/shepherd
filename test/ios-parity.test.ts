import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ANDROID,
  backfillEpic,
  backfillIssues,
  digestIssue,
  featureIssue,
  isNonUserFacing,
  isoWeek,
  isUiSourceChange,
  neutralizeMentions,
  parseEntry,
  prNumberFromSubject,
  snippet,
  type ResolvedEntry,
} from "../scripts/ios-parity";

const REPO = "acme/shepherd";

function entry(id: string, sinceVersion: string, body = "Body text."): ResolvedEntry {
  return {
    id,
    sinceVersion,
    titleKey: `feat_${id}_title`,
    bodyKey: `feat_${id}_body`,
    file: `ui/src/lib/feature-announcements/entries/v${sinceVersion}-${id}.ts`,
    titleEn: `Title ${id}`,
    titleDe: `Titel ${id}`,
    bodyEn: body,
    bodyDe: `DE ${body}`,
  };
}

test("parseEntry reads the catalog fragment shape", () => {
  const src = `import type { FeatureAnnouncement } from "../../feature-announcements";
export default {
  // comment
  id: "weekly-usage-push",
  sinceVersion: "2.7.0",
  titleKey: "feat_weekly_usage_push_title",
  bodyKey: "feat_weekly_usage_push_body",
  targetId: "x",
} satisfies FeatureAnnouncement;`;
  expect(parseEntry(src)).toEqual({
    id: "weekly-usage-push",
    sinceVersion: "2.7.0",
    titleKey: "feat_weekly_usage_push_title",
    bodyKey: "feat_weekly_usage_push_body",
  });
  expect(parseEntry(`export default { id: "x" }`)).toBeNull();
});

test("prNumberFromSubject takes the trailing squash-merge number", () => {
  expect(prNumberFromSubject("fix(x): thing (#3631) (#3699)")).toBe(3699);
  expect(prNumberFromSubject("chore: direct push")).toBeNull();
});

test("isUiSourceChange keeps ui/src code, drops tests and other packages", () => {
  expect(isUiSourceChange("ui/src/routes/+page.svelte")).toBe(true);
  expect(isUiSourceChange("ui/src/lib/foo.ts")).toBe(true);
  expect(isUiSourceChange("ui/src/lib/foo.test.ts")).toBe(false);
  expect(isUiSourceChange("ui/src/lib/__tests__/a.ts")).toBe(false);
  expect(isUiSourceChange("src/server.ts")).toBe(false);
});

test("isNonUserFacing skips docs/test/ci/build commits only", () => {
  expect(isNonUserFacing("docs: sync docs (#1)")).toBe(true);
  expect(isNonUserFacing("test(ui): cover x")).toBe(true);
  expect(isNonUserFacing("fix(ui): x")).toBe(false);
  expect(isNonUserFacing("feat(ui)!: x")).toBe(false);
});

test("neutralizeMentions breaks pings but keeps text readable", () => {
  expect(neutralizeMentions("bump @types/node, ask @kai")).toBe("bump @​types/node, ask @​kai");
  expect(neutralizeMentions("mail a@ b")).toBe("mail a@ b");
});

test("snippet collapses whitespace and cuts on a word boundary", () => {
  expect(snippet("a  b\n c")).toBe("a b c");
  const cut = snippet("word ".repeat(100), 30);
  expect(cut.endsWith(" …")).toBe(true);
  expect(cut.length).toBeLessThanOrEqual(32);
});

test("isoWeek follows ISO-8601 at year boundaries", () => {
  expect(isoWeek(new Date("2026-11-06T12:00:00Z"))).toBe("2026-W45");
  expect(isoWeek(new Date("2027-01-01T00:00:00Z"))).toBe("2026-W53");
  expect(isoWeek(new Date("2025-12-29T00:00:00Z"))).toBe("2026-W01");
});

test("featureIssue carries the marker, both languages and the source PR", () => {
  const d = featureIssue(
    entry("chat-room", "2.7.0"),
    { sha: "abc", subject: "feat(ui): room (#3712)" },
    REPO,
  );
  expect(d.marker).toBe("<!-- ios-parity:feature:chat-room -->");
  expect(d.title).toBe("iOS-Parität: Titel chat-room");
  expect(d.body.startsWith(d.marker)).toBe(true);
  expect(d.body).toContain("DE Body text.");
  expect(d.body).toContain("Body text.");
  expect(d.body).toContain("#3712 — feat(ui): room");
  expect(d.body).not.toContain("room (#3712)");
});

test("featureIssue links the commit when there is no PR number", () => {
  const d = featureIssue(
    entry("x", "2.7.0"),
    { sha: "0123456789abcdef", subject: "feat: direct" },
    REPO,
  );
  expect(d.body).toContain(`https://github.com/${REPO}/commit/0123456789abcdef`);
});

test("digestIssue lists every change under a week marker", () => {
  const d = digestIssue(
    "2026-W45",
    [
      { sha: "a", subject: "fix(ui): one (#1)" },
      { sha: "b", subject: "fix(ui): two (#2)" },
    ],
    REPO,
  );
  expect(d.marker).toBe("<!-- ios-parity:digest:2026-W45 -->");
  expect(d.body).toContain("- [ ] #1 — fix(ui): one");
  expect(d.body).toContain("- [ ] #2 — fix(ui): two");
});

test("backfillIssues packs whole release lines, oldest first, under the cap", () => {
  const entries = [
    entry("a", "1.9.0"),
    entry("b", "1.10.0"),
    entry("c", "1.10.1"),
    entry("d", "2.0.0"),
    entry("e", "2.0.1"),
    entry("f", "2.1.0"),
  ];
  const drafts = backfillIssues(entries, REPO, 3);
  expect(drafts.map((d) => d.title)).toEqual([
    "iOS-Parität Rückstand: PWA-Features v1.9–v1.10",
    "iOS-Parität Rückstand: PWA-Features v2.0–v2.1",
  ]);
  expect(drafts.map((d) => d.marker)).toEqual([
    "<!-- ios-parity:backfill:1.9-1.10 -->",
    "<!-- ios-parity:backfill:2.0-2.1 -->",
  ]);
  const ids = drafts.flatMap((d) => [...d.body.matchAll(/\(`([a-z]+)`/g)].map((m) => m[1]));
  expect(ids).toEqual(["a", "b", "c", "d", "e", "f"]);
});

test("backfillIssues gives an oversized release line its own issue", () => {
  const drafts = backfillIssues(
    [entry("a", "1.0.0"), entry("b", "1.1.0"), entry("c", "1.1.1")],
    REPO,
    1,
  );
  expect(drafts.map((d) => d.title)).toEqual([
    "iOS-Parität Rückstand: PWA-Features v1.0",
    "iOS-Parität Rückstand: PWA-Features v1.1",
  ]);
});

test("backfill bodies stay under GitHub's body limit at the default cap", () => {
  const long = "x".repeat(2000);
  const entries = Array.from({ length: 600 }, (_, i) =>
    entry(`f${i}`, `2.${Math.floor(i / 50)}.0`, long),
  );
  for (const d of backfillIssues(entries, REPO)) expect(d.body.length).toBeLessThan(65_536);
});

test("backfillEpic lists its children", () => {
  const d = backfillEpic([
    { number: 10, title: "A" },
    { number: 11, title: "B" },
  ]);
  expect(d.body).toContain("- [ ] #10 A");
  expect(d.body).toContain("- [ ] #11 B");
});

test("the iOS texts are exactly the ones already on GitHub", () => {
  const change = { sha: "abc", subject: "feat(ui): room (#3712)" };
  expect(featureIssue(entry("chat-room", "2.7.0"), change, REPO).body).toBe(
    [
      "<!-- ios-parity:feature:chat-room -->",
      "Die PWA hat ein neues Feature bekommen. Bitte prüfen, ob und wie die iOS-App es braucht.",
      "",
      "**Titel chat-room**",
      "",
      "DE Body text.",
      "",
      "<details><summary>English</summary>",
      "",
      "**Title chat-room**",
      "",
      "Body text.",
      "",
      "</details>",
      "",
      "- Feature-ID: `chat-room` (seit v2.7.0)",
      "- Katalog: [`ui/src/lib/feature-announcements/entries/v2.7.0-chat-room.ts`](https://github.com/acme/shepherd/blob/main/ui/src/lib/feature-announcements/entries/v2.7.0-chat-room.ts)",
      "- Eingeführt in: #3712 — feat(ui): room",
      "",
      "## Entscheidung",
      "",
      "- [ ] Auf iOS umgesetzt (PR verlinken)",
      "- [ ] Gibt es auf iOS bereits — Issue schließen",
      "- [ ] Bewusst nicht auf iOS — Begründung als Kommentar, Issue schließen",
      "",
      "_Automatisch angelegt von `.github/workflows/ios-parity.yml`._",
    ].join("\n"),
  );
  const fix = { sha: "a", subject: "fix(ui): one (#1)" };
  expect(digestIssue("2026-W45", [fix], REPO)).toEqual({
    marker: "<!-- ios-parity:digest:2026-W45 -->",
    title: "iOS-Parität: PWA-Änderungen 2026-W45 prüfen",
    body: [
      "<!-- ios-parity:digest:2026-W45 -->",
      "PWA-Änderungen an `ui/src` aus 2026-W45, die **kein** neues Katalog-Feature",
      "eingeführt haben (Fixes, Verfeinerungen). Neue Features haben ein eigenes",
      "`parity`-Issue. Abhaken, was auf iOS geprüft ist; für alles, was iOS",
      "nachziehen muss, ein eigenes `ios-app`-Issue anlegen und hier verlinken.",
      "",
      "- [ ] #1 — fix(ui): one",
      "",
      "_Automatisch angelegt von `.github/workflows/ios-parity.yml`._",
    ].join("\n"),
  });
});

test("the Android texts name Android and its own labels, never iOS", () => {
  const change = { sha: "abc", subject: "feat(ui): room (#3712)" };
  const drafts = [
    featureIssue(entry("chat-room", "2.7.0"), change, REPO, ANDROID),
    digestIssue("2027-W01", [change], REPO, ANDROID),
  ];
  expect(drafts.map((d) => d.marker)).toEqual([
    "<!-- android-parity:feature:chat-room -->",
    "<!-- android-parity:digest:2027-W01 -->",
  ]);
  expect(drafts[1]!.body).toContain("`parity:android`-Issue");
  expect(drafts[1]!.body).toContain("`android-app`-Issue");
  for (const d of drafts) {
    expect(d.title).toStartWith("Android-Parität: ");
    expect(d.body).not.toContain("iOS");
  }
});

// ── The script as the workflow runs it, against a git repo of its own and a fake `gh` ─────────

describe("the script", () => {
  const dir = mkdtempSync(join(tmpdir(), "parity-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(import.meta.dir, "../scripts/ios-parity.ts");
  const bin = join(dir, "bin");
  const state = join(dir, "state.json");
  const repo = join(dir, "repo");

  // No inherited GIT_*: inside a git hook it would point at the real repository.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
    PATH: `${bin}:${process.env.PATH}`,
    GH_STATE: state,
    GIT_CONFIG_GLOBAL: "/dev/null",
  };

  interface State {
    issues: { title: string; body: string; labels: string[] }[];
    labels: string[];
    calls: string[][];
    /** Refuse to create issues with this label. */
    failOn?: string;
  }
  const read = () => JSON.parse(readFileSync(state, "utf8")) as State;
  const titles = () => read().issues.map((i) => i.title);
  const reset = (s: Partial<State> = {}) =>
    writeFileSync(state, JSON.stringify({ issues: [], labels: [], calls: [], ...s }));

  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const git = (args: string[], date = "2027-01-05T10:00:00Z") =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: repo,
      env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      encoding: "utf8",
    }).trim();
  const commit = (files: Record<string, string>, subject: string, date?: string) => {
    for (const [path, text] of Object.entries(files)) write(join(repo, path), text);
    git(["add", "-A"]);
    git(["commit", "-q", "-m", subject], date);
    return git(["rev-parse", "HEAD"]);
  };
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [script, ...args], {
      cwd: repo,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

  const fragment = (id: string) => ({
    [`ui/src/lib/feature-announcements/entries/v2.14.0-${id}.ts`]: `export default { id: "${id}", sinceVersion: "2.14.0", titleKey: "t_${id}", bodyKey: "b_${id}" };`,
  });

  write(
    join(bin, "gh"),
    `#!${process.execPath}
const { readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const s = JSON.parse(readFileSync(process.env.GH_STATE, "utf8"));
s.calls.push(args);
const values = (flag) => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));
const fail = (why) => { console.error(why); process.exitCode = 1; };
const [group, verb, name] = args;
if (group === "repo") console.log("acme/shepherd");
else if (group === "label" && verb === "list") console.log(JSON.stringify(s.labels.map((name) => ({ name }))));
else if (group === "label" && verb === "create") {
  if (s.labels.includes(name) && !args.includes("--force")) fail("label exists: " + name);
  else if (!s.labels.includes(name)) s.labels.push(name);
} else if (group === "issue" && verb === "list") {
  const [label] = values("--label");
  console.log(JSON.stringify(s.issues.filter((i) => i.labels.includes(label)).map(({ body }) => ({ body }))));
} else if (group === "issue" && verb === "create") {
  const labels = values("--label");
  const unknown = labels.filter((l) => !s.labels.includes(l));
  if (unknown.length || labels.includes(s.failOn)) fail("cannot label");
  else {
    s.issues.push({ title: values("--title")[0], body: readFileSync(values("--body-file")[0], "utf8"), labels });
    console.log("https://github.com/acme/shepherd/issues/" + s.issues.length);
  }
} else fail("unexpected gh " + args.join(" "));
writeFileSync(process.env.GH_STATE, JSON.stringify(s));
`,
  );
  chmodSync(join(bin, "gh"), 0o755);

  mkdirSync(repo);
  git(["init", "-q", "-b", "main"]);
  const messages = JSON.stringify({ "t_new-thing": "Neu", "b_new-thing": "Text" });
  commit(
    { "ui/messages/en.json": messages, "ui/messages/de.json": messages },
    "chore: start",
    "2026-12-01T10:00:00Z",
  );
  commit({ "ui/src/old.ts": "1" }, "fix(ui): before the comparison (#1)", "2026-12-31T10:00:00Z");
  const beforeFeature = commit({ "ui/src/new.ts": "1" }, "fix(ui): after it (#2)");
  const head = commit(fragment("new-thing"), "feat(ui): new thing (#3)");
  const withApp = commit(fragment("android-app"), "feat(android): the app (#4)");

  const features = ["features", "--base", beforeFeature, "--head", head];
  const IOS_TITLE = "iOS-Parität: Neu";
  const ANDROID_TITLE = "Android-Parität: Neu";
  // What GitHub has today: no label for the Android SDK yet.
  const LABELS_TODAY = ["parity", "ios-app", "requires-macos", "android-app"];

  test("a dry run prints one iOS and one Android issue and writes nothing", () => {
    reset();
    const printed = [...run(...features, "--dry-run").matchAll(/=== \[dry-run\] (.*)/g)];
    expect(printed.map((m) => m[1]!)).toEqual([IOS_TITLE, ANDROID_TITLE]);
    expect(read().calls).toEqual([
      ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"],
    ]);
  });

  test("a run files both with their labels, and a second run files nothing", () => {
    reset({ labels: LABELS_TODAY });
    run(...features);
    expect(read().issues.map((i) => [i.title, i.labels])).toEqual([
      [IOS_TITLE, ["parity", "ios-app", "requires-macos"]],
      [ANDROID_TITLE, ["parity:android", "android-app", "requires-android-sdk"]],
    ]);
    run(...features);
    expect(titles()).toEqual([IOS_TITLE, ANDROID_TITLE]);
  });

  test("labels: `parity` as before, missing Android ones created, existing ones left alone", () => {
    reset({ labels: LABELS_TODAY });
    run(...features);
    const created = read().calls.filter((c) => c[0] === "label" && c[1] === "create");
    expect(created.map((c) => [c[2]!, c.includes("--force")])).toEqual([
      ["parity", true],
      ["parity:android", false],
      ["requires-android-sdk", false],
    ]);
    expect(created[0]!.at(-1)).toBe("iOS ↔ PWA feature parity (auto-created by ios-parity.yml)");
  });

  test("an Android failure leaves the iOS issue, and the next run adds only the missing one", () => {
    reset({ labels: LABELS_TODAY, failOn: "parity:android" });
    expect(() => run(...features)).toThrow();
    expect(titles()).toEqual([IOS_TITLE]);
    writeFileSync(state, JSON.stringify({ ...read(), failOn: undefined }));
    run(...features);
    expect(titles()).toEqual([IOS_TITLE, ANDROID_TITLE]);
  });

  test("the announcement of the Android app asks nothing of Android", () => {
    reset({ labels: LABELS_TODAY });
    run("features", "--base", head, "--head", withApp);
    expect(titles()).toEqual(["iOS-Parität: android-app"]);
  });

  test("the digest: one issue per app, Android without older changes, no duplicates", () => {
    reset({ labels: LABELS_TODAY });
    const digest = ["digest", "--now", "2027-01-06T06:00:00Z"];
    run(...digest);
    run(...digest);
    const { issues } = read();
    expect(issues.map((i) => i.title)).toEqual([
      "iOS-Parität: PWA-Änderungen 2027-W01 prüfen",
      "Android-Parität: PWA-Änderungen 2027-W01 prüfen",
    ]);
    const listed = issues.map((i) => [...i.body.matchAll(/^- \[ \] (#\d+)/gm)].map((m) => m[1]!));
    expect(listed).toEqual([["#1", "#2"], ["#2"]]);
  });

  test("the digest of a past week leaves out what came after it", () => {
    reset({ labels: LABELS_TODAY });
    run("digest", "--now", "2027-01-04T00:00:00Z");
    expect(titles()).toEqual(["iOS-Parität: PWA-Änderungen 2026-W53 prüfen"]);
    expect(read().issues[0]!.body).not.toContain("#2 ");
  });

  test("the backlog stays iOS only", () => {
    reset();
    const out = run("backfill", "--dry-run");
    expect(out).toContain("iOS-Parität Rückstand");
    expect(out).not.toContain("Android-Parität");
  });
});
