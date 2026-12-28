import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveFor, installArchive } from "../scripts/check-workflows";

test("archiveFor: one pinned archive per supported platform", () => {
  const targets: [string, string, string][] = [
    ["linux", "x64", "linux_amd64"],
    ["linux", "arm64", "linux_arm64"],
    ["darwin", "x64", "darwin_amd64"],
    ["darwin", "arm64", "darwin_arm64"],
  ];
  const hashes = targets.map(([platform, arch, name]) => {
    const { url, sha256 } = archiveFor(platform, arch);
    expect(url).toEndWith(`_${name}.tar.gz`);
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    return sha256;
  });
  expect(new Set(hashes).size).toBe(targets.length);
});

test("archiveFor: an unsupported platform throws instead of skipping the check", () => {
  expect(() => archiveFor("win32", "x64")).toThrow("win32-x64");
});

test("installArchive: a wrong hash installs nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbitre-"));
  try {
    const bin = join(dir, "3.2.0", "arbitre");
    expect(() => installArchive(new Uint8Array([1, 2, 3]), "0".repeat(64), bin)).toThrow("SHA-256");
    expect(existsSync(join(dir, "3.2.0"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every accepted finding has a reason, and none is hidden inline", async () => {
  const config = Bun.YAML.parse(readFileSync(".github/arbitre.yaml", "utf8")) as {
    ignores: { rule: string | string[]; reason?: string }[];
  };
  expect(config.ignores.length).toBeGreaterThan(0);
  for (const { rule, reason } of config.ignores) {
    expect(reason?.trim(), `ignore for ${rule}`).toBeTruthy();
  }
  const inline = /#\s*(?:arbitre|j?actionlint)\s+ignore=|#\s*zizmor:\s*ignore/;
  for await (const file of new Bun.Glob(".github/**/*.{yml,yaml}").scan({ dot: true })) {
    expect(readFileSync(file, "utf8"), file).not.toMatch(inline);
  }
});
