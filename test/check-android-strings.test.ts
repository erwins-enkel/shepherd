import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogProblems, usedKeys } from "../scripts/check-android-strings";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts/check-android-strings.ts");

type Pair = { en: Record<string, unknown>; de: Record<string, unknown> };
const { rules } = JSON.parse(
  readFileSync(join(ROOT, "android/build-logic/src/test/resources/catalog-cases.json"), "utf8"),
) as { rules: { rule: string; accepted: Pair; rejected: Pair }[] };

describe("catalog rules shared with the Gradle task", () => {
  test.each(rules.map((r) => [r.rule, r] as const))("%s", (_, { accepted, rejected }) => {
    expect(catalogProblems(accepted.en, accepted.de)).toEqual([]);
    expect(catalogProblems(rejected.en, rejected.de)).not.toEqual([]);
  });
});

test("usedKeys finds Kotlin and XML references, not the framework's", () => {
  expect(
    usedKeys(
      `R.string.one, android.R.string.ok, stringResource(R.string.two_2) "@string/three" "@android:string/ok"`,
    ),
  ).toEqual(["one", "two_2", "three"]);
});

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Runs the command the way CI does, on a checkout whose app uses only `used`. */
function run({ en, de }: Pair, kotlin = "R.string.used") {
  const root = mkdtempSync(join(tmpdir(), "android-strings-"));
  dirs.push(root);
  mkdirSync(join(root, "ui/messages"), { recursive: true });
  mkdirSync(join(root, "android/app/src/main"), { recursive: true });
  writeFileSync(join(root, "ui/messages/en.json"), JSON.stringify(en));
  writeFileSync(join(root, "ui/messages/de.json"), JSON.stringify(de));
  writeFileSync(join(root, "android/app/src/main/A.kt"), kotlin);
  const { exitCode, stderr } = Bun.spawnSync([process.execPath, SCRIPT, root]);
  return { exitCode, stderr: stderr.toString() };
}

test("a placeholder mismatch in a key Android does not use fails", () => {
  const r = run({
    en: { used: "Used", web_only: "{count} left" },
    de: { used: "Benutzt", web_only: "{anzahl} übrig" },
  });
  expect(r.exitCode).toBe(1);
  expect(r.stderr).toContain("web_only uses different placeholders: en {count}, de {anzahl}");
});

test("a used key that is gone fails and names the file", () => {
  const catalog = { used: "Used" };
  expect(run({ en: catalog, de: catalog }).exitCode).toBe(0);
  const r = run({ en: catalog, de: catalog }, "R.string.gone");
  expect(r.exitCode).toBe(1);
  expect(r.stderr).toContain("android/app/src/main/A.kt uses gone");
});

test("this repository passes", () => {
  const { exitCode, stderr } = Bun.spawnSync([process.execPath, SCRIPT]);
  expect(stderr.toString()).toBe("");
  expect(exitCode).toBe(0);
});
