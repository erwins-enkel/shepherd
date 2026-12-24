// #4088: the readiness analyzer runs on the server's single loop, so `src/readiness.ts` must do
// all file I/O through `node:fs/promises` — no sync `node:fs` API, imported or called. The
// repo agent-config scanner (#4596) serves the same Readiness tab and is held to the same rule.
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

for (const file of [
  "readiness.ts",
  "readiness-overview.ts",
  "readiness-overview-core.ts",
  "repo-agent-config.ts",
  "harden.ts",
  "repo-files.ts",
  "readiness-source.ts",
]) {
  const source = await readFile(join(import.meta.dir, "../src", file), "utf8");

  describe(file, () => {
    test("imports only types from node:fs", () => {
      const fsImports = [...source.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"(?:node:)?fs";/gms)];
      for (const m of fsImports) expect(m[1]).toBe("type ");
      expect(source).not.toMatch(/require\(\s*"(?:node:)?fs"\s*\)/);
    });

    test("calls no *Sync API", () => {
      expect(source.match(/\b\w+Sync\s*\(/g) ?? []).toEqual([]);
    });
  });
}
