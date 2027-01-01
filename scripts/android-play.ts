#!/usr/bin/env bun
/**
 * Android builds for the Google Play internal test; run by `.github/workflows/android-play.yml`.
 *
 *   gate                      does HEAD differ from the build testers have? Writes `build` and `upload`
 *                             to $GITHUB_OUTPUT
 *   upload <bundle> <number> <name>
 *                             publishes the bundle to the internal test, with its release notes
 *   check-notes <base>        fails when a release note is broken, or a feat/fix/perf pull request
 *                             ($PR_TITLE) changes the app since <base> without adding one
 *
 * Google Play is the record of the last upload: the release name is the app's version name, which ends
 * in the commit (`0.1.0+<12 hex>`, android/app/build.gradle.kts). Trees are compared, not history,
 * because the last upload can come from a commit that is not in main's history (the first ones did).
 *
 * `gate` and `upload` read the service account from $PLAY_SERVICE_ACCOUNT (base64 of its JSON key).
 * Never print it, the token made from it, or an error that could quote either.
 */
import { execFileSync } from "node:child_process";
import { createSign } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { usedKeys } from "./check-android-strings";

/** What the app is built from, as GitHub path filters. */
export const APP_INPUTS = [
  "android/**",
  "contracts/openapi.kotlin.yaml",
  "!android/**/src/test/**",
  "!android/**/*.md",
  "!android/parity/**",
  "!android/release-notes/**",
];
/** Built into the app too, but only a text the app uses makes a new build. */
export const MESSAGES = ["ui/messages/en.json", "ui/messages/de.json"];
export const NOTES_DIR = "android/release-notes";
const APP_SOURCES = ["android/app/src/main", "android/client/src/main"];

const PACKAGE = "run.shepherd.android";
const NOTE_MAX = 110;
/** Google's limit per language. */
const NOTES_MAX = 500;
const LANGUAGES = {
  en: { play: "en-US", heading: "New:", nothing: "Updated components and texts." },
  de: { play: "de-DE", heading: "Neu:", nothing: "Aktualisierte Bausteine und Texte." },
} as const;
type Language = keyof typeof LANGUAGES;

// ── Git ─────────────────────────────────────────────────────────────────────

const git = (root: string, ...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
const lines = (text: string) => text.split("\n").filter(Boolean);

function hasCommit(root: string, rev: string): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", `${rev}^{commit}`], { cwd: root, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Fetches a commit that is on no branch any more, e.g. an upload from before the app was on main. */
function fetchFromGitHub(root: string, short: string): void {
  const path = `repos/${process.env.GITHUB_REPOSITORY}/commits/${short}`;
  const sha = execFileSync("gh", ["api", path, "--jq", ".sha"], { encoding: "utf8" }).trim();
  git(root, "fetch", "-q", "--depth=1", "origin", sha);
}

/** The commit of a release as something git can read here; null (with a warning) when it can't. */
export function readableCommit(
  root: string,
  short: string | null,
  fetchCommit: typeof fetchFromGitHub = fetchFromGitHub,
): string | null {
  if (!short) {
    warn("The last release in the internal test names no commit, so everything counts as changed.");
    return null;
  }
  if (hasCommit(root, short)) return short;
  try {
    fetchCommit(root, short);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
  }
  if (hasCommit(root, short)) return short;
  warn(`Commit ${short} of the last upload can't be read, so everything counts as changed.`);
  return null;
}

const pathspec = (filter: string) =>
  filter.startsWith("!") ? `:(exclude,glob)${filter.slice(1)}` : `:(glob)${filter}`;

function appTexts(root: string): Set<string> {
  const src = join(root, "android/app/src");
  const files = [...new Bun.Glob("**/*.{kt,xml}").scanSync({ cwd: src })];
  return new Set(
    files
      .filter((file) => !file.startsWith("test/"))
      .flatMap((file) => usedKeys(readFileSync(join(src, file), "utf8"))),
  );
}

/** Everything the app is built from that differs between `since` and HEAD. */
export function appChanges(root: string, since: string): string[] {
  const files = lines(
    git(root, "diff", "--name-only", since, "HEAD", "--", ...APP_INPUTS.map(pathspec)),
  );
  const used = appTexts(root);
  const texts = MESSAGES.flatMap((file) => {
    const [before, now] = [since, "HEAD"].map(
      (rev) => JSON.parse(git(root, "show", `${rev}:${file}`)) as Record<string, unknown>,
    );
    return [...used].filter((key) => before![key] !== now![key]).map((key) => `${file}: ${key}`);
  });
  return [...files, ...texts];
}

// ── Release notes ───────────────────────────────────────────────────────────

type Note = Record<Language, string>;

/** What is wrong with one release note file; empty when nothing is. */
export function noteProblems(text: string): string[] {
  let note: unknown;
  try {
    note = JSON.parse(text);
  } catch {
    return ["is not valid JSON"];
  }
  if (typeof note !== "object" || note === null) return ["is not an object"];
  const languages = Object.keys(LANGUAGES);
  const unknown = Object.keys(note).filter((key) => !languages.includes(key));
  return [
    ...unknown.map((key) => `has the unknown field "${key}"`),
    ...languages.flatMap((lang) => {
      const value: unknown = (note as Record<string, unknown>)[lang];
      if (typeof value !== "string" || !value.trim()) return [`has no "${lang}" text`];
      if (value.includes("\n")) return [`has a line break in "${lang}"`];
      const over = [...value].length - NOTE_MAX;
      return over > 0 ? [`is ${over} characters too long in "${lang}" (${NOTE_MAX} at most)`] : [];
    }),
  ];
}

/** The notes added since the last upload, newest first; all of them when that is unknown. */
export function newNotes(root: string, since: string | null): Note[] {
  const isNote = (file: string) => file.endsWith(".json");
  const added = new Set(
    since
      ? lines(
          git(
            root,
            ...["diff", "--name-only", "--no-renames", "--diff-filter=A", since, "HEAD"],
            ...["--", NOTES_DIR],
          ),
        )
      : lines(git(root, "ls-tree", "-r", "--name-only", "HEAD", "--", NOTES_DIR)),
  );
  const newestFirst = lines(
    git(
      root,
      ...["log", "--format=", "--name-only", "--no-renames", "--diff-filter=A"],
      ...["HEAD", "--", NOTES_DIR],
    ),
  );
  return [...new Set(newestFirst)]
    .filter((file) => added.has(file) && isNote(file))
    .map((file) => {
      const text = git(root, "show", `HEAD:${file}`);
      const problems = noteProblems(text);
      if (problems.length) throw new Error(`${file} ${problems.join(", ")}`);
      return JSON.parse(text) as Note;
    });
}

/** One language's notes for Google Play. What doesn't fit is left out by whole lines. */
export function notesText(notes: Note[], lang: Language): string {
  const { heading, nothing } = LANGUAGES[lang];
  if (!notes.length) return nothing;
  let text: string = heading;
  for (const note of notes) {
    const longer = `${text}\n• ${note[lang].trim()}`;
    if ([...longer].length > NOTES_MAX) break;
    text = longer;
  }
  return text;
}

const releaseNotes = (notes: Note[]) =>
  (Object.keys(LANGUAGES) as Language[]).map((lang) => ({
    language: LANGUAGES[lang].play,
    text: notesText(notes, lang),
  }));

/** Why a pull request can't merge because of its release notes; empty when it can. */
export function missingNotes(root: string, base: string, title: string): string[] {
  const dir = join(root, NOTES_DIR);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  const problems = files.flatMap((file) =>
    noteProblems(readFileSync(join(dir, file), "utf8")).map((p) => `${NOTES_DIR}/${file} ${p}`),
  );
  const touched = git(root, "diff", "--name-only", base, "HEAD", "--", ...APP_SOURCES);
  const added = git(root, "diff", "--name-only", "--diff-filter=A", base, "HEAD", "--", NOTES_DIR);
  if (/^(feat|fix|perf)\b/.test(title) && touched && !added)
    problems.push(
      `This pull request changes the app but tells testers nothing about it. Add ${NOTES_DIR}/<topic>.json ` +
        `with one sentence per language: { "en": "…", "de": "…" }, at most ${NOTE_MAX} characters each.`,
    );
  return problems;
}

// ── Google Play ─────────────────────────────────────────────────────────────

type Release = {
  name?: string;
  versionCodes?: string[];
  status?: string;
  releaseNotes?: { language: string; text: string }[];
};
type Track = { track: string; releases?: Release[] };
type CallOptions = { json?: unknown; bundle?: Uint8Array<ArrayBuffer> };
export type Call = (method: string, path: string, options?: CallOptions) => Promise<unknown>;

const HOSTS = {
  api: "https://androidpublisher.googleapis.com",
  token: "https://oauth2.googleapis.com/token",
};

/** The signed request for an access token. Its errors never quote the key. */
function assertion(serviceAccount: string, audience: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  try {
    const account = JSON.parse(Buffer.from(serviceAccount, "base64").toString("utf8"));
    const claims = {
      iss: account.client_email,
      scope: "https://www.googleapis.com/auth/androidpublisher",
      aud: audience,
      iat: now,
      exp: now + 3600,
    };
    const head = `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}`;
    return `${head}.${createSign("SHA256").update(head).sign(account.private_key, "base64url")}`;
  } catch {
    throw new Error("PLAY_SERVICE_ACCOUNT is not the base64 of a service account's JSON key");
  }
}

/** Signs in and returns a function that calls the app's `edits` API. */
export async function signIn(serviceAccount: string, hosts = HOSTS): Promise<Call> {
  const res = await fetch(hosts.token, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: assertion(serviceAccount, hosts.token),
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Signing in to Google failed: ${res.status} ${await res.text()}`);
  const { access_token: token } = (await res.json()) as { access_token: string };
  return async (method, path, { json, bundle } = {}) => {
    const url = `${hosts.api}${bundle ? "/upload" : ""}/androidpublisher/v3/applications/${PACKAGE}/edits${path}`;
    const answer = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": bundle ? "application/octet-stream" : "application/json",
      },
      body: bundle ?? (json === undefined ? undefined : JSON.stringify(json)),
      signal: AbortSignal.timeout(bundle ? 10 * 60_000 : 2 * 60_000),
    });
    const text = await answer.text();
    if (!answer.ok) throw new Error(`Google Play: ${method} ${path}: ${answer.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };
}

/** Google changes nothing until an edit is committed. One that isn't is deleted again. */
async function withEdit<T>(
  call: Call,
  work: (id: string, commit: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const { id } = (await call("POST", "", { json: {} })) as { id: string };
  let committed = false;
  try {
    return await work(id, async () => {
      // Without this, the upload would cancel a review that is running for something else.
      await call("POST", `/${id}:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW`);
      committed = true;
    });
  } finally {
    if (!committed)
      await call("DELETE", `/${id}`).catch((e: Error) =>
        warn(`The unused edit was not deleted: ${e.message}`),
      );
  }
}

async function tracksOf(call: Call, edit: string): Promise<{ all: Track[]; internal: Track }> {
  const { tracks: all = [] } = (await call("GET", `/${edit}/tracks`)) as { tracks?: Track[] };
  // Google's guide says "qa", its answers also say "internal".
  const internal = all.find(({ track }) => track === "internal" || track === "qa");
  if (!internal)
    throw new Error(
      `Google Play lists no internal test, only: ${all.map((t) => t.track).join(", ") || "nothing"}`,
    );
  return { all, internal };
}

const newestCode = (releases: Release[]) =>
  Math.max(0, ...releases.flatMap((r) => r.versionCodes ?? []).map(Number));
const completed = (track: Track) => (track.releases ?? []).filter((r) => r.status === "completed");

/** The build testers have: its name and the commit in it. Null when nothing was released yet. */
export async function lastUpload(
  call: Call,
): Promise<{ name: string; commit: string | null } | null> {
  const releases = await withEdit(call, async (edit) =>
    completed((await tracksOf(call, edit)).internal),
  );
  const newest = releases.sort((a, b) => newestCode([b]) - newestCode([a]))[0];
  if (!newest) return null;
  const name = newest.name ?? "";
  return { name, commit: /\+([0-9a-f]{12})(?![0-9a-f])/.exec(name)?.[1] ?? null };
}

export type Build = {
  number: number;
  /** The app's version name. */
  name: string;
  bundle: Uint8Array<ArrayBuffer>;
  notes: { language: string; text: string }[];
};

async function release(call: Call, build: Build, status: "completed" | "draft"): Promise<void> {
  await withEdit(call, async (edit, commit) => {
    const { all, internal } = await tracksOf(call, edit);
    const newest = newestCode(all.flatMap((t) => t.releases ?? []));
    if (build.number <= newest)
      throw new Error(`Build ${build.number} is not higher than ${newest}, which Google has`);
    const { versionCode } = (await call("POST", `/${edit}/bundles?uploadType=media`, {
      bundle: build.bundle,
    })) as { versionCode: number };
    if (versionCode !== build.number)
      throw new Error(`Google reads build ${versionCode} from the bundle, not ${build.number}`);
    const next: Release = {
      name: build.name,
      versionCodes: [String(build.number)],
      status,
      releaseNotes: build.notes,
    };
    // A draft doesn't replace the build testers have.
    const kept = status === "draft" ? completed(internal) : [];
    await call("PUT", `/${edit}/tracks/${internal.track}`, {
      json: { track: internal.track, releases: [next, ...kept] },
    });
    await commit();
  });
}

/** Gives a build to the internal testers. Throws whenever they don't get it. */
export async function publish(call: Call, build: Build): Promise<void> {
  try {
    await release(call, build, "completed");
  } catch (e) {
    if (!/only releases with status draft/i.test((e as Error).message)) throw e;
    await release(call, build, "draft");
    throw new Error(
      `Build ${build.number} is only a draft: Google takes nothing else until the app was reviewed once. ` +
        "Release it in the Play Console (Internal testing). See android/PLAYSTORE.md, “Google only takes drafts”.",
      { cause: e },
    );
  }
}

// ── Commands ────────────────────────────────────────────────────────────────

const annotate = (kind: string, text: string) =>
  console.log(
    `::${kind}::${text.replaceAll("%", "%25").replaceAll("\r", "").replaceAll("\n", "%0A")}`,
  );
const warn = (text: string) => annotate("warning", text);

function report(file: "GITHUB_OUTPUT" | "GITHUB_STEP_SUMMARY", text: string): void {
  const path = process.env[file];
  if (path) appendFileSync(path, `${text}\n`);
}

async function decide(root: string, account: string): Promise<{ build: boolean; reason: string }> {
  const last = await lastUpload(await signIn(account));
  if (!last) return { build: true, reason: "The internal test has no release yet." };
  const since = readableCommit(root, last.commit);
  if (!since) return { build: true, reason: `Can't compare with the last upload (${last.name}).` };
  const changes = appChanges(root, since);
  if (!changes.length) return { build: false, reason: `The app is the same as in ${last.name}.` };
  const more = changes.length > 1 ? ` and ${changes.length - 1} more` : "";
  return { build: true, reason: `Changed since ${last.name}: ${changes[0]}${more}.` };
}

async function gate(root: string): Promise<void> {
  const account = process.env.PLAY_SERVICE_ACCOUNT;
  if (!account)
    warn("The secret PLAY_SERVICE_ACCOUNT is missing: this build is not uploaded to Google Play.");
  const { build, reason } = account
    ? await decide(root, account)
    : { build: true, reason: "Without access to Google Play, every run builds." };
  console.log(reason);
  report("GITHUB_STEP_SUMMARY", reason);
  report("GITHUB_OUTPUT", `build=${build}\nupload=${build && !!account}`);
}

async function upload(root: string, path: string, number: number, name: string): Promise<void> {
  const call = await signIn(process.env.PLAY_SERVICE_ACCOUNT ?? "");
  // Read again: another upload may have finished since the gate.
  const last = await lastUpload(call);
  const since = last && readableCommit(root, last.commit);
  const notes = releaseNotes(newNotes(root, since));
  await publish(call, { number, name, notes, bundle: new Uint8Array(readFileSync(path)) });
  const text = notes.map((n) => `**${n.language}**\n\n${n.text}`).join("\n\n");
  console.log(`Build ${number} (${name}) is with the internal testers.\n\n${text}`);
  report("GITHUB_STEP_SUMMARY", `Build ${number} (${name}) is with the testers.\n\n${text}`);
}

async function main([command, ...args]: string[]): Promise<void> {
  const root = join(import.meta.dir, "..");
  if (command === "gate") return gate(root);
  const [path, number, name] = args;
  if (command === "upload" && path && Number(number) && name)
    return upload(root, path, Number(number), name);
  if (command === "check-notes" && args[0]) {
    const problems = missingNotes(root, args[0], process.env.PR_TITLE ?? "");
    if (problems.length) throw new Error(problems.join("\n"));
    return console.log("✓ android release notes");
  }
  throw new Error(
    "Usage: android-play.ts gate | upload <bundle> <number> <name> | check-notes <base>",
  );
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    annotate("error", (e as Error).message);
    process.exitCode = 1;
  }
}
