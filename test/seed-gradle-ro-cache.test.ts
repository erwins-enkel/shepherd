import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { seededGradleCache } from "../src/android-sdk";

const SCRIPT = resolve(import.meta.dir, "../scripts/seed-gradle-ro-cache.sh");
let base: string;
let cache: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "seed-gradle-"));
  cache = join(base, "state/gradle-ro-cache");
  makeHome(join(base, "gradle"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function makeHome(home: string) {
  mkdirSync(join(home, "caches/modules-2/files-2.1"), { recursive: true });
  for (const f of ["files-2.1/a.jar", "modules-2.lock", "gc.properties"])
    writeFileSync(join(home, "caches/modules-2", f), "x");
}
const seed = (home = join(base, "gradle")) =>
  Bun.spawnSync(["bash", SCRIPT, home], {
    env: { PATH: process.env.PATH!, HOME: base, SHEPHERD_DB: join(base, "state/shepherd.db") },
  });
const gens = () => readdirSync(cache).filter((n) => n.startsWith("gen-"));

test("copies the modules without lock files; sessions get the resolved generation", async () => {
  expect(await seededGradleCache(cache)).toBeNull();
  expect(seed().exitCode).toBe(0);
  const first = (await seededGradleCache(cache))!;
  expect(first).toMatch(/\/gen-[^/]+$/);
  expect(readdirSync(join(first, "modules-2"))).toEqual(["files-2.1"]);
  expect(existsSync(join(first, "modules-2/files-2.1/a.jar"))).toBe(true);
  expect(seed().exitCode).toBe(0);
  expect(await seededGradleCache(cache)).not.toBe(first);
  expect(existsSync(first)).toBe(true); // a running session still has it mounted
  seed();
  expect(gens()).toHaveLength(2);
});

test("refuses a session's Gradle home, also through a symlink, and an empty one", () => {
  const session = join(base, "state/android/s1/gradle");
  makeHome(session);
  symlinkSync(session, join(base, "link"));
  for (const home of [session, join(base, "link")]) {
    const out = seed(home);
    expect(out.exitCode).toBe(1);
    expect(out.stderr.toString()).toContain("refusing");
  }
  mkdirSync(join(base, "empty"));
  expect(seed(join(base, "empty")).exitCode).toBe(1);
  expect(existsSync(cache)).toBe(false);
});

test("a `current` that leads elsewhere is not used", async () => {
  mkdirSync(cache, { recursive: true });
  symlinkSync(join(base, "gradle/caches"), join(cache, "current"));
  expect(await seededGradleCache(cache)).toBeNull();
});
