#!/usr/bin/env bun
/**
 * Guards the Android app's texts on every pull request.
 *
 * The app turns the whole of `ui/messages/{en,de}.json` into string resources at build time
 * (`android/build-logic`, `MessageCatalog.kt`), but a change to `ui/messages` alone does not start
 * the Android workflow. So this checks, for every key, all the rules that build refuses a catalog
 * for, and that every key the app uses exists. `catalog-cases.json` is run by both sides' tests:
 * a new rule needs a case there and an implementation here and in `MessageCatalog.kt`.
 *
 * Usage: bun run check:android-strings
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Catalog = Record<string, unknown>;

const JAVA_KEYWORDS = new Set(
  (
    "abstract assert boolean break byte case catch char class const continue default do double " +
    "else enum extends false final finally float for goto if implements import instanceof int " +
    "interface long native new null package private protected public return short static strictfp " +
    "super switch synchronized this throw throws transient true try void volatile while _"
  ).split(" "),
);

function placeholders(text: unknown): string {
  if (typeof text !== "string") return "";
  const names = [...text.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]!);
  return [...new Set(names)].sort().join(", ");
}

/** Every entry except metadata such as `$schema`. */
function entries(catalog: Catalog): Map<string, unknown> {
  return new Map(Object.entries(catalog).filter(([key]) => !key.startsWith("$")));
}

/** Why the Android build would refuse this pair of catalogs; empty when it wouldn't. */
export function catalogProblems(enCatalog: Catalog, deCatalog: Catalog): string[] {
  const en = entries(enCatalog);
  const de = entries(deCatalog);
  const problems: string[] = [];
  for (const [locale, catalog] of [["en", en] as const, ["de", de] as const]) {
    for (const [key, value] of catalog) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || JAVA_KEYWORDS.has(key))
        problems.push(`${locale}: ${key} is not a valid resource name`);
      if (typeof value !== "string") problems.push(`${locale}: ${key} is not a text`);
    }
  }
  for (const key of en.keys()) if (!de.has(key)) problems.push(`${key} is missing in de`);
  for (const key of de.keys()) if (!en.has(key)) problems.push(`${key} is missing in en`);
  for (const [key, value] of en) {
    const [inEn, inDe] = [placeholders(value), placeholders(de.get(key))];
    if (de.has(key) && inEn !== inDe)
      problems.push(`${key} uses different placeholders: en {${inEn}}, de {${inDe}}`);
  }
  return problems;
}

/** String resources one Kotlin or XML file refers to. */
export function usedKeys(source: string): string[] {
  // The lookbehind leaves the framework's `android.R.string.ok` / `@android:string/ok` alone.
  const refs = source.matchAll(/(?<!android\.)\bR\.string\.(\w+)|@string\/(\w+)/g);
  return [...refs].map((m) => (m[1] ?? m[2])!);
}

/** All problems of a checkout. */
export function check(root: string): string[] {
  const load = (locale: string) =>
    JSON.parse(readFileSync(join(root, "ui/messages", `${locale}.json`), "utf8")) as Catalog;
  const en = load("en");
  const problems = catalogProblems(en, load("de"));
  const src = join(root, "android/app/src");
  if (!existsSync(src)) return [...problems, `${src} does not exist`];
  for (const file of new Bun.Glob("**/*.{kt,xml}").scanSync({ cwd: src })) {
    for (const key of usedKeys(readFileSync(join(src, file), "utf8"))) {
      if (!Object.hasOwn(en, key))
        problems.push(`android/app/src/${file} uses ${key}, which is not in ui/messages`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const problems = check(process.argv[2] ?? join(import.meta.dir, ".."));
  if (problems.length > 0) {
    console.error(`✗ android strings:\n${problems.map((p) => `  ${p}`).join("\n")}`);
    process.exit(1);
  }
  console.log("✓ android strings: ui/messages can become Android resources, every used key exists");
}
