import { test, expect } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claudeConfigPath,
  ensureRepoRootTrusted,
  readRepoRootTrusted,
  stripProjectSettings,
  trustRepoRoot,
} from "../src/claude-trust";

async function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "claude-trust-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ── path selection: config-dir-aware target (#1075 blocking) ─────────────────
// Mirrors sandbox.ts:404 — the seed/read MUST hit the same file Claude uses, else a
// custom-config-dir install seeds the wrong file (wedge persists) and reads the wrong
// file (read-gate never trips → spurious rewrite every run).
test("claudeConfigPath targets $HOME/.claude.json for the default config dir", () => {
  const home = "/home/alice";
  expect(claudeConfigPath(home, `${home}/.claude`)).toBe("/home/alice/.claude.json");
});

test("claudeConfigPath targets ${CLAUDE_CONFIG_DIR}/.claude.json for a custom config dir", () => {
  const home = "/home/alice";
  expect(claudeConfigPath(home, "/custom/cfg")).toBe("/custom/cfg/.claude.json");
});

// ── round-trip ───────────────────────────────────────────────────────────────
test("untrusted → trust → trusted", async () => {
  await withTmp(async (dir) => {
    const cfg = join(dir, ".claude.json");
    await writeFile(
      cfg,
      JSON.stringify({ projects: { "/repo": { hasTrustDialogAccepted: false } } }),
    );

    expect(await readRepoRootTrusted(cfg, "/repo")).toBe(false);
    await trustRepoRoot(cfg, "/repo");
    expect(await readRepoRootTrusted(cfg, "/repo")).toBe(true);
  });
});

test("trust preserves sibling project fields and other top-level keys", async () => {
  await withTmp(async (dir) => {
    const cfg = join(dir, ".claude.json");
    await writeFile(
      cfg,
      JSON.stringify({
        oauthAccount: { email: "a@b.c" },
        projects: {
          "/repo": { history: [1, 2, 3], hasTrustDialogAccepted: false },
          "/other": { hasTrustDialogAccepted: true },
        },
      }),
    );

    await trustRepoRoot(cfg, "/repo");
    const j = JSON.parse(await readFile(cfg, "utf8"));

    expect(j.projects["/repo"].hasTrustDialogAccepted).toBe(true);
    expect(j.projects["/repo"].history).toEqual([1, 2, 3]); // sibling field intact
    expect(j.projects["/other"].hasTrustDialogAccepted).toBe(true); // other project intact
    expect(j.oauthAccount).toEqual({ email: "a@b.c" }); // other top-level key intact
  });
});

test("readRepoRootTrusted → false for a missing file; trust creates it", async () => {
  await withTmp(async (dir) => {
    const cfg = join(dir, ".claude.json"); // does not exist yet
    expect(await readRepoRootTrusted(cfg, "/repo")).toBe(false);

    await trustRepoRoot(cfg, "/repo");
    const j = JSON.parse(await readFile(cfg, "utf8"));
    expect(j.projects["/repo"].hasTrustDialogAccepted).toBe(true);
  });
});

test("malformed JSON → readRepoRootTrusted false; trust rewrites a clean file", async () => {
  await withTmp(async (dir) => {
    const cfg = join(dir, ".claude.json");
    await writeFile(cfg, "{ not valid json ");

    expect(await readRepoRootTrusted(cfg, "/repo")).toBe(false);
    await trustRepoRoot(cfg, "/repo");
    expect(await readRepoRootTrusted(cfg, "/repo")).toBe(true);
  });
});

test("trust writes compact JSON (no pretty-print reflow)", async () => {
  await withTmp(async (dir) => {
    const cfg = join(dir, ".claude.json");
    await writeFile(cfg, JSON.stringify({ projects: {} }));

    await trustRepoRoot(cfg, "/repo");
    const raw = await readFile(cfg, "utf8");
    expect(raw).not.toContain("\n"); // compact — single line
    expect(JSON.parse(raw).projects["/repo"].hasTrustDialogAccepted).toBe(true);
  });
});

test("ensureRepoRootTrusted seeds an untrusted dir and leaves a trusted one untouched", async () => {
  await withTmp(async (dir) => {
    const cfg = join(dir, ".claude.json");
    await writeFile(cfg, JSON.stringify({ projects: {} }));

    await ensureRepoRootTrusted(cfg, "/repo");
    expect(await readRepoRootTrusted(cfg, "/repo")).toBe(true);

    // Already trusted → read-gated, so the file is not rewritten. Byte-compare rather than
    // trusting mtime: the second call is sub-ms after the first.
    const before = await readFile(cfg, "utf8");
    await ensureRepoRootTrusted(cfg, "/repo");
    expect(await readFile(cfg, "utf8")).toBe(before);
  });
});

test("ensureRepoRootTrusted preserves unrelated project state", async () => {
  await withTmp(async (dir) => {
    const cfg = join(dir, ".claude.json");
    await writeFile(
      cfg,
      JSON.stringify({ projects: { "/other": { history: ["x"] } }, hasCompletedOnboarding: true }),
    );

    await ensureRepoRootTrusted(cfg, "/repo");
    const j = JSON.parse(await readFile(cfg, "utf8"));
    expect(j.projects["/other"].history).toEqual(["x"]);
    expect(j.hasCompletedOnboarding).toBe(true);
    expect(j.projects["/repo"].hasTrustDialogAccepted).toBe(true);
  });
});

// ── private rewrite: the config holds account state, so it stays owner-only ──
async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777;
}

async function tempLeftovers(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.includes(".tmp."));
}

test("trust narrows an existing group/world-readable config to owner-only", async () => {
  await withTmp(async (dir) => {
    const cfg = join(dir, ".claude.json");
    await writeFile(cfg, JSON.stringify({ projects: {} }));
    await chmod(cfg, 0o644);

    await trustRepoRoot(cfg, "/repo");

    expect(await modeOf(cfg)).toBe(0o600);
  });
});

test("trust creates a missing config owner-only", async () => {
  await withTmp(async (dir) => {
    const cfg = join(dir, ".claude.json");

    await trustRepoRoot(cfg, "/repo");

    expect(await modeOf(cfg)).toBe(0o600);
  });
});

test("trust does not write through a symlink planted at a pid-derived temp path", async () => {
  await withTmp(async (dir) => {
    const cfg = join(dir, ".claude.json");
    const target = join(dir, "target");
    await writeFile(target, "original");
    await symlink(target, `${cfg}.tmp.${process.pid}`);

    await trustRepoRoot(cfg, "/repo");

    expect(await readFile(target, "utf8")).toBe("original");
    expect(await readRepoRootTrusted(cfg, "/repo")).toBe(true);
  });
});

test("trust rejects and removes its temp file when the final rename fails", async () => {
  await withTmp(async (dir) => {
    const cfg = join(dir, ".claude.json");
    await mkdir(cfg); // rename(file, directory) fails

    await expect(trustRepoRoot(cfg, "/repo")).rejects.toThrow();

    expect(await tempLeftovers(dir)).toEqual([]);
  });
});

test("concurrent trust calls in one process do not collide on the temp file", async () => {
  await withTmp(async (dir) => {
    const cfg = join(dir, ".claude.json");

    await Promise.all([trustRepoRoot(cfg, "/repo-a"), trustRepoRoot(cfg, "/repo-b")]);

    expect(await tempLeftovers(dir)).toEqual([]);
    // Last writer wins (documented on trustRepoRoot), so at least one dir is seeded.
    const { projects } = JSON.parse(await readFile(cfg, "utf8"));
    expect(Object.keys(projects).length).toBeGreaterThan(0);
  });
});

// ── #4439: reviewer checkouts lose their project settings ──────────────────────

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

test("stripProjectSettings removes settings.json + settings.local.json, keeps the rest", async () => {
  await withTmp(async (dir) => {
    await mkdir(join(dir, ".claude", "agents"), { recursive: true });
    await writeFile(join(dir, ".claude", "settings.json"), '{"permissions":{"allow":["Bash"]}}');
    await writeFile(join(dir, ".claude", "settings.local.json"), "{}");
    await writeFile(join(dir, ".claude", "agents", "x.md"), "agent");
    await writeFile(join(dir, "CLAUDE.md"), "rules");
    await stripProjectSettings(dir);
    expect(await exists(join(dir, ".claude", "settings.json"))).toBe(false);
    expect(await exists(join(dir, ".claude", "settings.local.json"))).toBe(false);
    expect(await readFile(join(dir, ".claude", "agents", "x.md"), "utf8")).toBe("agent");
    expect(await readFile(join(dir, "CLAUDE.md"), "utf8")).toBe("rules");
  });
});

test("stripProjectSettings: no .claude dir → no-op", async () => {
  await withTmp(async (dir) => {
    await stripProjectSettings(dir);
    expect(await readdir(dir)).toEqual([]);
  });
});

test("stripProjectSettings: a symlinked .claude is unlinked, its target untouched", async () => {
  await withTmp(async (dir) => {
    const outside = join(dir, "outside");
    const wt = join(dir, "wt");
    await mkdir(outside);
    await mkdir(wt);
    await writeFile(join(outside, "settings.json"), "keep");
    await symlink(outside, join(wt, ".claude"));
    await stripProjectSettings(wt);
    expect(await exists(join(wt, ".claude"))).toBe(false);
    expect(await readFile(join(outside, "settings.json"), "utf8")).toBe("keep");
  });
});

test("stripProjectSettings: a symlinked settings.json is unlinked, its target untouched", async () => {
  await withTmp(async (dir) => {
    const wt = join(dir, "wt");
    await mkdir(join(wt, ".claude"), { recursive: true });
    await writeFile(join(dir, "target.json"), "keep");
    await symlink(join(dir, "target.json"), join(wt, ".claude", "settings.json"));
    await stripProjectSettings(wt);
    expect(await exists(join(wt, ".claude", "settings.json"))).toBe(false);
    expect(await readFile(join(dir, "target.json"), "utf8")).toBe("keep");
  });
});
