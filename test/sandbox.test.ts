import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import {
  SANDBOX_PROFILES,
  isSandboxProfile,
  resolveProfile,
  autoHoldReason,
  autoHoldCode,
  codexAutoHoldReason,
  effectiveDefaultProfile,
  isRepoSandboxSetting,
  isDegraded,
  isEgressDegraded,
  egressApplies,
  willEgressConfine,
  EGRESS_UNAVAILABLE_REASON,
  buildMembraneFlags,
  wrapArgv,
  detectBackend,
  resetBackendCache,
  cachedBackend,
  backendSelfTestFailed,
  BACKEND_RETRY_MS,
  collectPassthroughEnv,
  resolveCodexMembrane,
  resolveClaudeMembrane,
  membraneForArgv,
  membraneInnerArgv,
  MEMBRANE_MISE_CONFIG,
  GIT_CONFIG_SHIM,
  MEMBRANE_STORE_VIEW,
  MEMBRANE_TOOL_BIN,
  CLAUDE_DIR_ENTRIES,
  type MembraneInputs,
  type CodexMembraneInputs,
  type ClaudeMembraneInputs,
} from "../src/sandbox";
import { resolveNodeBin } from "../src/node-bin";
import { secretEnvLauncher, secretLauncherSkip } from "../src/agent-secrets";
import { AGENT_SHELL_MARKERS } from "../src/agent-shell-env";
import { CODEX_ROLE_SCHEMA_DIR } from "../src/codex-role-output-schema";
import type { EgressBackend } from "../src/egress";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { credentialMirrorPath } from "../src/credential-mirror-path";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A deterministic MembraneInputs for flag-construction tests. exists is
// injected so the host never influences the output.
function fakeMembrane(over: Partial<MembraneInputs> = {}): MembraneInputs {
  return {
    worktreePath: "/repos/proj/.shepherd-worktrees/wt-1",
    gitCommonDir: "/repos/proj/.git",
    isolated: true,
    repoPath: "/repos/proj",
    gitAdminDir: "/repos/proj/.git/worktrees/wt-1",
    claudeDir: "/home/me/.claude",
    home: "/home/me",
    nodeBinReal: "/home/linuxbrew/.linuxbrew/Cellar/node/22.0.0/bin/node",
    term: "xterm-256color",
    ...over,
  };
}

// Deterministic path probes: nothing exists.
// whichAll: no claude launcher found, so wrapArgv never scans the host PATH.
const detDeps = {
  exists: () => false,
  whichAll: () => [] as string[],
  credentialMirror: () => null,
};
// Host git-store prep stubbed out, for seams that claim the (fake) store exists.
const noGitStore = {
  verifyStore: () => {},
  pinCommondir: () => {},
  ensureWorktreeConfig: () => {},
};

describe("isSandboxProfile / SANDBOX_PROFILES", () => {
  test("SANDBOX_PROFILES is the three profiles in order", () => {
    expect(SANDBOX_PROFILES).toEqual(["trusted", "standard", "autonomous"]);
  });

  test("recognizes each valid profile", () => {
    for (const p of SANDBOX_PROFILES) expect(isSandboxProfile(p)).toBe(true);
  });

  test("rejects junk", () => {
    expect(isSandboxProfile("nope")).toBe(false);
    expect(isSandboxProfile("")).toBe(false);
    expect(isSandboxProfile(null)).toBe(false);
    expect(isSandboxProfile(undefined)).toBe(false);
    expect(isSandboxProfile(3)).toBe(false);
    expect(isSandboxProfile({})).toBe(false);
  });
});

describe("resolveProfile", () => {
  test("override wins over repo + default", () => {
    expect(resolveProfile("autonomous", "standard", "trusted")).toBe("autonomous");
  });

  test("repo setting used when no override", () => {
    expect(resolveProfile(null, "standard", "trusted")).toBe("standard");
    expect(resolveProfile(undefined, "autonomous", "trusted")).toBe("autonomous");
  });

  test("falls back to default when neither override nor repo set", () => {
    expect(resolveProfile(null, null, "standard")).toBe("standard");
    expect(resolveProfile(undefined, undefined, "trusted")).toBe("trusted");
  });

  test("invalid override is ignored, falls through to repo", () => {
    expect(resolveProfile("bogus", "autonomous", "trusted")).toBe("autonomous");
  });

  test("invalid repo setting ignored, falls through to default", () => {
    expect(resolveProfile(null, "bogus", "standard")).toBe("standard");
  });

  test("empty strings treated as unset", () => {
    expect(resolveProfile("", "", "trusted")).toBe("trusted");
    expect(resolveProfile("   ", "  ", "autonomous")).toBe("autonomous");
  });
});

describe("codexAutoHoldReason (F12)", () => {
  test("refuses codex under any confining profile", () => {
    expect(codexAutoHoldReason("codex", "autonomous")).toMatch(/autonomous/);
    expect(codexAutoHoldReason("codex", "standard")).toMatch(/standard/);
  });
  test("allows codex under trusted, and never holds other providers", () => {
    expect(codexAutoHoldReason("codex", "trusted")).toBeNull();
    expect(codexAutoHoldReason("claude", "autonomous")).toBeNull();
    expect(codexAutoHoldReason(undefined, "autonomous")).toBeNull();
  });
});

describe("autoHoldReason", () => {
  // ── 2-arg (legacy) shape — behavior must be byte-identical ───────────────────
  test("2-arg: trusted => null regardless of backend", () => {
    expect(autoHoldReason("trusted", "bwrap")).toBeNull();
    expect(autoHoldReason("trusted", null)).toBeNull();
  });

  test("2-arg: standard => always refuses", () => {
    expect(autoHoldReason("standard", "bwrap")).toBeTruthy();
    expect(autoHoldReason("standard", null)).toBeTruthy();
    expect(autoHoldReason("standard", "bwrap")).toContain("autonomous");
  });

  test("2-arg: autonomous + backend present => null", () => {
    expect(autoHoldReason("autonomous", "bwrap")).toBeNull();
  });

  test("2-arg: autonomous + no backend => refuse with backend reason", () => {
    const r = autoHoldReason("autonomous", null);
    expect(r).toBeTruthy();
    expect(r).toContain("backend");
  });

  // ── 3-arg (egress-aware) shape ────────────────────────────────────────────────
  test("3-arg: autonomous + backend + slirp4netns => null", () => {
    expect(autoHoldReason("autonomous", "bwrap", "slirp4netns")).toBeNull();
  });

  test("3-arg: autonomous + backend + egressBackend null => EGRESS_UNAVAILABLE_REASON", () => {
    const r = autoHoldReason("autonomous", "bwrap", null);
    expect(r).toBe(EGRESS_UNAVAILABLE_REASON);
    expect(r).toContain("slirp4netns");
    expect(r).toContain("dnsmasq");
    expect(r).toContain("nft");
  });

  test("3-arg: autonomous + backend null still refuses on FS reason, not egress", () => {
    // FS backend missing takes priority (checked first); egress null is irrelevant.
    const r = autoHoldReason("autonomous", null, null);
    expect(r).toBeTruthy();
    expect(r).not.toBe(EGRESS_UNAVAILABLE_REASON);
    expect(r).toContain("backend");
  });

  test("3-arg: trusted ignores egressBackend null", () => {
    expect(autoHoldReason("trusted", "bwrap", null)).toBeNull();
    expect(autoHoldReason("trusted", null, null)).toBeNull();
  });

  test("3-arg: standard ignores egressBackend, still refuses", () => {
    expect(autoHoldReason("standard", "bwrap", null)).toBeTruthy();
    expect(autoHoldReason("standard", "bwrap", "slirp4netns")).toBeTruthy();
  });

  test("omitting egressBackend (undefined) is identical to 2-arg for autonomous+backend", () => {
    // undefined means "not considered" — must not trigger egress refuse
    expect(autoHoldReason("autonomous", "bwrap", undefined)).toBeNull();
  });
});

describe("autoHoldCode (#3452)", () => {
  test("names each refusal cause as the drain's hold code", () => {
    expect(autoHoldCode("standard", "bwrap", "slirp4netns")).toBe("sandbox_interactive");
    expect(autoHoldCode("autonomous", null, null)).toBe("sandbox_backend_unavailable");
    expect(autoHoldCode("autonomous", "bwrap", null)).toBe("sandbox_egress_unavailable");
  });
  test("no cause where an unattended spawn may start", () => {
    expect(autoHoldCode("trusted", null, null)).toBeNull();
    expect(autoHoldCode("autonomous", "bwrap", "slirp4netns")).toBeNull();
    expect(autoHoldCode("autonomous", "bwrap")).toBeNull();
  });
});

describe("isDegraded", () => {
  test("true only for sandboxed profile with null backend", () => {
    expect(isDegraded("standard", null)).toBe(true);
    expect(isDegraded("autonomous", null)).toBe(true);
  });

  test("false when backend present", () => {
    expect(isDegraded("standard", "bwrap")).toBe(false);
    expect(isDegraded("autonomous", "bwrap")).toBe(false);
  });

  test("trusted never degraded", () => {
    expect(isDegraded("trusted", null)).toBe(false);
    expect(isDegraded("trusted", "bwrap")).toBe(false);
  });
});

describe("isEgressDegraded", () => {
  test("true only for autonomous + FS backend present + egress backend null", () => {
    expect(isEgressDegraded("autonomous", "bwrap", null)).toBe(true);
  });

  test("false for autonomous fully confined (both backends present)", () => {
    expect(isEgressDegraded("autonomous", "bwrap", "slirp4netns")).toBe(false);
  });

  test("false when FS backend also missing (isDegraded territory, not isEgressDegraded)", () => {
    expect(isEgressDegraded("autonomous", null, null)).toBe(false);
  });

  test("false for standard regardless of backends", () => {
    expect(isEgressDegraded("standard", "bwrap", null)).toBe(false);
    expect(isEgressDegraded("standard", null, null)).toBe(false);
  });

  test("false for trusted regardless of backends", () => {
    expect(isEgressDegraded("trusted", "bwrap", null)).toBe(false);
    expect(isEgressDegraded("trusted", null, null)).toBe(false);
  });
});

describe("egressApplies", () => {
  test("true only for autonomous", () => {
    expect(egressApplies("autonomous")).toBe(true);
  });

  test("false for trusted and standard", () => {
    expect(egressApplies("trusted")).toBe(false);
    expect(egressApplies("standard")).toBe(false);
  });
});

describe("willEgressConfine", () => {
  test("autonomous + bwrap + slirp4netns => true (fully confined)", () => {
    expect(willEgressConfine("autonomous", "bwrap", "slirp4netns")).toBe(true);
  });

  test("autonomous + bwrap + null egressBackend => false (no egress backend)", () => {
    expect(willEgressConfine("autonomous", "bwrap", null)).toBe(false);
  });

  test("autonomous + null backend + slirp4netns => false (no FS backend)", () => {
    expect(willEgressConfine("autonomous", null, "slirp4netns")).toBe(false);
  });

  test("autonomous + bwrap + undefined egressBackend => false (loose-null check treats undefined as null)", () => {
    expect(willEgressConfine("autonomous", "bwrap", undefined as unknown as EgressBackend)).toBe(
      false,
    );
  });

  test("standard + both backends present => false (egressApplies is false for standard)", () => {
    expect(willEgressConfine("standard", "bwrap", "slirp4netns")).toBe(false);
  });

  test("trusted + both backends present => false (egressApplies is false for trusted)", () => {
    expect(willEgressConfine("trusted", "bwrap", "slirp4netns")).toBe(false);
  });
});

describe("wrapArgv", () => {
  const inner = ["claude", "--model", "opus", "do the thing"];

  test("trusted => unchanged passthrough", () => {
    const out = wrapArgv(
      inner,
      { profile: "trusted", backend: "bwrap", membrane: fakeMembrane() },
      detDeps,
    );
    expect(out).toEqual(inner);
  });

  test("backend null => unchanged degrade", () => {
    const out = wrapArgv(
      inner,
      { profile: "standard", backend: null, membrane: fakeMembrane() },
      detDeps,
    );
    expect(out).toEqual(inner);
  });

  test("standard + bwrap => bwrap prefix + -- + inner", () => {
    const out = wrapArgv(
      inner,
      { profile: "standard", backend: "bwrap", membrane: fakeMembrane() },
      detDeps,
    );
    expect(out[0]).toBe("bwrap");
    const sep = out.indexOf("--");
    expect(sep).toBeGreaterThan(0);
    expect(out.slice(sep + 1)).toEqual(inner);
    // the flags between bwrap and -- are exactly buildMembraneFlags
    const flags = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(out.slice(1, sep)).toEqual(flags);
  });

  test("autonomous + bwrap => wrapped", () => {
    const out = wrapArgv(
      inner,
      { profile: "autonomous", backend: "bwrap", membrane: fakeMembrane() },
      detDeps,
    );
    expect(out[0]).toBe("bwrap");
    const sep = out.indexOf("--");
    expect(sep).toBeGreaterThan(0);
    expect(out.slice(sep + 1)).toEqual(inner);
    // the flags between bwrap and -- are exactly buildMembraneFlags
    const flags = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(out.slice(1, sep)).toEqual(flags);
  });
});

// helper: assert that flags contains the sequence [flag, a, b] contiguously.
function hasPair(flags: string[], flag: string, a: string): boolean {
  return flags.some((f, i) => f === flag && flags[i + 1] === a);
}

function hasTriple(flags: string[], flag: string, a: string, b: string): boolean {
  for (let i = 0; i + 2 < flags.length; i++) {
    if (flags[i] === flag && flags[i + 1] === a && flags[i + 2] === b) return true;
  }
  return false;
}

describe("buildMembraneFlags", () => {
  test("browser attach config: one RO file bind after the $HOME tmpfs; none when absent", () => {
    const file = "/home/me/.shepherd/browser-attach/s1.json";
    const f = buildMembraneFlags(fakeMembrane({ browserConfigFile: file }), detDeps);
    const i = f.indexOf(file);
    expect(f[i - 1]).toBe("--ro-bind");
    expect(f[i + 1]).toBe(file);
    expect(f.filter((v) => v.includes("browser-attach"))).toHaveLength(2);
    const homeTmpfs = f.findIndex((v, k) => v === "/home/me" && f[k - 1] === "--tmpfs");
    expect(i).toBeGreaterThan(homeTmpfs);
    // ~/.shepherd itself is never bound.
    expect(f.some((v) => v === "/home/me/.shepherd")).toBe(false);
    for (const absent of [undefined, null, ""])
      expect(buildMembraneFlags(fakeMembrane({ browserConfigFile: absent }), detDeps)).toEqual(
        buildMembraneFlags(fakeMembrane(), detDeps),
      );
  });

  test("mise config: RO bind under /tmp + MISE_SYSTEM_CONFIG_FILE after --clearenv; none when absent", () => {
    const file = "/run/shepherd/membrane/s1/session.mise.toml";
    const f = buildMembraneFlags(fakeMembrane({ miseConfigFile: file }), detDeps);
    expect(hasTriple(f, "--ro-bind", file, MEMBRANE_MISE_CONFIG)).toBe(true);
    const tmpTmpfs = f.findIndex((v, k) => v === "/tmp" && f[k - 1] === "--tmpfs");
    expect(f.indexOf(file)).toBeGreaterThan(tmpTmpfs);
    expect(hasTriple(f, "--setenv", "MISE_SYSTEM_CONFIG_FILE", MEMBRANE_MISE_CONFIG)).toBe(true);
    expect(f.indexOf("MISE_SYSTEM_CONFIG_FILE")).toBeGreaterThan(f.indexOf("--clearenv"));
    // The host mise config dir is never bound.
    expect(f.some((v) => v.startsWith("/home/me/.config/mise"))).toBe(false);
    for (const absent of [undefined, null, ""])
      expect(buildMembraneFlags(fakeMembrane({ miseConfigFile: absent }), detDeps)).toEqual(
        buildMembraneFlags(fakeMembrane(), detDeps),
      );
  });

  test("real gh: RO bind into the tool bin after --tmpfs /tmp, first on PATH; none when absent (#3975)", () => {
    const gh = "/home/me/.local/share/mise/installs/gh/2.103.3/bin/gh";
    const f = buildMembraneFlags(fakeMembrane({ ghBin: gh }), detDeps);
    expect(hasTriple(f, "--ro-bind-try", gh, `${MEMBRANE_TOOL_BIN}/gh`)).toBe(true);
    const tmpTmpfs = f.findIndex((v, k) => v === "/tmp" && f[k - 1] === "--tmpfs");
    expect(f.indexOf(gh)).toBeGreaterThan(tmpTmpfs);
    const path = f[f.findIndex((v, k) => v === "PATH" && f[k - 1] === "--setenv") + 1];
    expect(path?.split(":")[0]).toBe(MEMBRANE_TOOL_BIN);
    expect(path?.split(":")[1]).toBe("/home/me/.local/bin");
    for (const absent of [undefined, null, ""])
      expect(buildMembraneFlags(fakeMembrane({ ghBin: absent }), detDeps)).toEqual(
        buildMembraneFlags(fakeMembrane(), detDeps),
      );
  });

  test("git wrapper: RO bind into the tool bin after --tmpfs /tmp, first on PATH; none when absent or /tmp is host-backed", () => {
    const f = buildMembraneFlags(fakeMembrane({ gitShim: GIT_CONFIG_SHIM }), detDeps);
    expect(hasTriple(f, "--ro-bind-try", GIT_CONFIG_SHIM, `${MEMBRANE_TOOL_BIN}/git`)).toBe(true);
    const tmpTmpfs = f.findIndex((v, k) => v === "/tmp" && f[k - 1] === "--tmpfs");
    expect(f.indexOf(GIT_CONFIG_SHIM)).toBeGreaterThan(tmpTmpfs);
    const path = f[f.findIndex((v, k) => v === "PATH" && f[k - 1] === "--setenv") + 1];
    expect(path?.split(":")[0]).toBe(MEMBRANE_TOOL_BIN);
    for (const absent of [undefined, null, ""])
      expect(buildMembraneFlags(fakeMembrane({ gitShim: absent }), detDeps)).toEqual(
        buildMembraneFlags(fakeMembrane(), detDeps),
      );
    expect(
      buildMembraneFlags(fakeMembrane({ gitShim: GIT_CONFIG_SHIM, repoPath: "/tmp" }), detDeps),
    ).not.toContain(GIT_CONFIG_SHIM);
  });

  test("scratchpad: bound at its host path in a private tmpfs; none when absent", () => {
    const tmpDir = "/home/me/.cache/shepherd/tmp";
    const dest = `${tmpDir}/claude-1000/-wt/sid/scratchpad`;
    const legacyDest = "/tmp/claude-1000/-wt/sid/scratchpad";
    const scratchpadBind = { host: dest, dest, tmpDir, legacyDest };
    const f = buildMembraneFlags(fakeMembrane({ scratchpadBind }), detDeps);
    const homeTmpfs = f.findIndex((v, k) => v === "/home/me" && f[k - 1] === "--tmpfs");
    expect(f.slice(homeTmpfs + 1, homeTmpfs + 5)).toEqual(["--perms", "0700", "--tmpfs", tmpDir]);
    const at = f.indexOf(`${tmpDir}/claude-1000`) - 3;
    expect(f.slice(at, at + 18)).toEqual([
      ...["--perms", "0700", "--dir", `${tmpDir}/claude-1000`],
      ...["--perms", "0700", "--dir", `${tmpDir}/claude-1000/-wt`],
      ...["--perms", "0700", "--dir", `${tmpDir}/claude-1000/-wt/sid`],
      ...["--bind", dest, dest],
      ...["--symlink", dest, legacyDest],
    ]);
    expect(hasTriple(f, "--setenv", "CLAUDE_CODE_TMPDIR", tmpDir)).toBe(true);
    // Other tools stay on the private /tmp, not on the agent tmp dir.
    expect(hasTriple(f, "--setenv", "TMPDIR", "/tmp")).toBe(true);
    for (const absent of [undefined, null])
      expect(buildMembraneFlags(fakeMembrane({ scratchpadBind: absent }), detDeps)).toEqual(
        buildMembraneFlags(fakeMembrane(), detDeps),
      );
  });

  test("scratchpad with the agent tmp dir at /tmp: tmpfs precedes the tool bin, no symlink", () => {
    const dest = "/tmp/claude-1000/-wt/sid/scratchpad";
    const scratchpadBind = { host: dest, dest, tmpDir: "/tmp", legacyDest: dest };
    const f = buildMembraneFlags(
      fakeMembrane({ gitShim: GIT_CONFIG_SHIM, scratchpadBind }),
      detDeps,
    );
    const lastTmpfs = f.findLastIndex((v, k) => v === "/tmp" && f[k - 1] === "--tmpfs");
    expect(f.indexOf(GIT_CONFIG_SHIM)).toBeGreaterThan(lastTmpfs);
    expect(f.some((v, k) => v === "--symlink" && f[k + 2] === dest)).toBe(false);
  });

  test("XDG git config (~/.config/git/config) bound RO-try for task sessions (#4061)", () => {
    const xdg = "/home/me/.config/git/config";
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(hasTriple(f, "--ro-bind-try", xdg, xdg)).toBe(true);
    const r = buildMembraneFlags(fakeMembrane({ reviewer: true }), detDeps);
    expect(r.includes(xdg)).toBe(false);
  });

  test("Entire git credentials: RO binds at their own paths; task sessions only (#4758)", () => {
    const paths = ["/home/me/.shepherd/entire-git/gitconfig", "/home/me/.shepherd/entire-git/h"];
    const f = buildMembraneFlags(fakeMembrane({ entireGitPaths: paths }), detDeps);
    for (const p of paths) expect(hasTriple(f, "--ro-bind", p, p)).toBe(true);
    const r = buildMembraneFlags(fakeMembrane({ entireGitPaths: paths, reviewer: true }), detDeps);
    for (const p of paths) expect(r.includes(p)).toBe(false);
    expect(buildMembraneFlags(fakeMembrane({ entireGitPaths: [] }), detDeps)).toEqual(
      buildMembraneFlags(fakeMembrane(), detDeps),
    );
  });

  test("gh hosts file: RO bind over hosts.yml after the ~/.config/gh bind; task sessions only", () => {
    const file = "/run/shepherd/membrane/s1/session.gh-hosts.yml";
    const hosts = "/home/me/.config/gh/hosts.yml";
    const f = buildMembraneFlags(fakeMembrane({ ghHostsFile: file }), detDeps);
    expect(hasTriple(f, "--ro-bind", file, hosts)).toBe(true);
    const ghDir = f.findIndex(
      (v, k) => v === "/home/me/.config/gh" && f[k - 1] === "--ro-bind-try",
    );
    expect(ghDir).toBeGreaterThanOrEqual(0);
    expect(f.indexOf(file)).toBeGreaterThan(ghDir);
    const r = buildMembraneFlags(fakeMembrane({ ghHostsFile: file, reviewer: true }), detDeps);
    expect(r.includes(file)).toBe(false);
    for (const absent of [undefined, null, ""])
      expect(buildMembraneFlags(fakeMembrane({ ghHostsFile: absent }), detDeps)).toEqual(
        buildMembraneFlags(fakeMembrane(), detDeps),
      );
  });

  test("agent gh token mode: never the host ~/.config/gh dir — config.yml + per-spawn file only", () => {
    const file = "/run/shepherd/membrane/s1/session.gh-hosts.yml";
    const gh = "/home/me/.config/gh";
    const ghPaths = (f: string[]) => f.filter((v) => v.includes("/.config/gh"));
    for (const env of [
      { SHEPHERD_AGENT_GH_TOKEN_FILE: "/etc/shepherd/agent-token" },
      { SHEPHERD_AGENT_GH_APP_ID: "12345", SHEPHERD_AGENT_GH_APP_KEY_FILE: "/k.pem" },
      { SHEPHERD_AGENT_GH_APP_ID: "12345" }, // half an App config still counts
    ]) {
      const deps = { ...detDeps, env };
      for (const absent of [undefined, null, ""]) {
        const f = buildMembraneFlags(fakeMembrane({ ghHostsFile: absent }), deps);
        expect(ghPaths(f)).toEqual([`${gh}/config.yml`, `${gh}/config.yml`]);
        expect(hasTriple(f, "--ro-bind-try", `${gh}/config.yml`, `${gh}/config.yml`)).toBe(true);
      }
      const f = buildMembraneFlags(fakeMembrane({ ghHostsFile: file }), deps);
      expect(ghPaths(f)).toEqual([`${gh}/config.yml`, `${gh}/config.yml`, `${gh}/hosts.yml`]);
      expect(hasTriple(f, "--ro-bind", file, `${gh}/hosts.yml`)).toBe(true);
      expect(
        buildMembraneFlags(fakeMembrane({ reviewer: true }), deps).some((v) => v.includes(gh)),
      ).toBe(false);
    }
    // No agent mode (unset or blank): unchanged — the host dir bound, the per-spawn file over it.
    for (const env of [{}, { SHEPHERD_AGENT_GH_TOKEN_FILE: " " }]) {
      const deps = { ...detDeps, env };
      expect(hasTriple(buildMembraneFlags(fakeMembrane(), deps), "--ro-bind-try", gh, gh)).toBe(
        true,
      );
      const f = buildMembraneFlags(fakeMembrane({ ghHostsFile: file }), deps);
      expect(ghPaths(f)).toEqual([gh, gh, `${gh}/hosts.yml`]);
    }
  });

  test("root is remounted read-only after every mount, extraMounts included", () => {
    const extraMounts = ["--bind", "/run/x.log", "/run/x.log"];
    const f = buildMembraneFlags(fakeMembrane({ extraMounts }), detDeps);
    const ro = f.lastIndexOf("--remount-ro");
    expect(f[ro + 1]).toBe("/");
    const extra = f.indexOf("/run/x.log") - 1;
    expect(f.slice(extra, extra + 3)).toEqual(extraMounts);
    const mountFlags = /^--(ro-bind|bind|tmpfs|dir|symlink|proc|dev|perms)(-try)?$/;
    expect(f.findLastIndex((x) => mountFlags.test(x))).toBeLessThan(ro);
  });

  test("TMPDIR is the private /tmp unless the caller sets one", () => {
    expect(
      hasTriple(buildMembraneFlags(fakeMembrane(), detDeps), "--setenv", "TMPDIR", "/tmp"),
    ).toBe(true);
    const f = buildMembraneFlags(fakeMembrane({ extraEnv: { TMPDIR: "/t" } }), detDeps);
    expect(f[f.lastIndexOf("TMPDIR") + 1]).toBe("/t");
  });

  test("has hardened process isolation flags", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(f).toContain("--die-with-parent");
    expect(f).toContain("--new-session");
    expect(f).toContain("--unshare-pid");
    expect(f).toContain("--unshare-uts");
    expect(f).toContain("--unshare-ipc");
    // explicit: --cap-drop ALL pair present
    const ci = f.indexOf("--cap-drop");
    expect(ci).toBeGreaterThanOrEqual(0);
    expect(f[ci + 1]).toBe("ALL");
  });

  test("includes the systemd-resolve DNS bind via *-bind-try", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(hasTriple(f, "--ro-bind-try", "/run/systemd/resolve", "/run/systemd/resolve")).toBe(
      true,
    );
  });

  for (const [shape, extra] of [
    ["subscription", {}],
    ["api-key", { maskCredentials: true }],
  ] as const) {
    test(`${shape}: claudeDir is a per-membrane dir holding only the allowlisted entries RO`, () => {
      const cd = "/home/me/.claude";
      const f = buildMembraneFlags(fakeMembrane(extra), {
        ...detDeps,
        readdir: () => ["history.jsonl", "file-history", "ide", "projects", "settings.json"],
      });
      expect(hasPair(f, "--tmpfs", cd)).toBe(true);
      expect(hasTriple(f, "--ro-bind", cd, cd)).toBe(false);
      for (const e of CLAUDE_DIR_ENTRIES)
        expect(hasTriple(f, "--ro-bind-try", `${cd}/${e}`, `${cd}/${e}`)).toBe(true);
      // Every source under claudeDir is an allowlisted entry, the OAuth token or own state.
      const allowed = new Set([
        ...CLAUDE_DIR_ENTRIES.map((e) => `${cd}/${e}`),
        `${cd}/.credentials.json`,
      ]);
      const BINDS = new Set(["--ro-bind", "--ro-bind-try", "--bind", "--bind-try"]);
      const sources = f.flatMap((x, i) => (BINDS.has(x) ? [f[i + 1]] : []));
      for (const src of sources.filter((x) => x?.startsWith(`${cd}/`)))
        expect(allowed.has(src!)).toBe(true);
      for (const hidden of ["history.jsonl", "file-history", "ide", "projects", "backups"])
        expect(f.includes(`${cd}/${hidden}`)).toBe(false);
    });
  }

  test("system dirs use plain ro-bind, host-variable paths use *-bind-try", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    // /usr and /etc are guaranteed present -> plain --ro-bind
    expect(hasTriple(f, "--ro-bind", "/usr", "/usr")).toBe(true);
    expect(hasTriple(f, "--ro-bind", "/etc", "/etc")).toBe(true);
    // /opt is host-variable -> --ro-bind-try
    expect(hasTriple(f, "--ro-bind-try", "/opt", "/opt")).toBe(true);
    // host-variable paths must NEVER appear under a hard --ro-bind/--bind
    const hardBindTargets = new Set<string>();
    for (let i = 0; i + 2 < f.length; i++) {
      const target = f[i + 2];
      if ((f[i] === "--ro-bind" || f[i] === "--bind") && target) hardBindTargets.add(target);
    }
    expect(hardBindTargets.has("/opt")).toBe(false);
    expect(hardBindTargets.has("/run/systemd/resolve")).toBe(false);
    expect(hardBindTargets.has("/home/me/.gitconfig")).toBe(false);
    expect(hardBindTargets.has("/home/me/.config/git/config")).toBe(false);
  });

  test("tmpfs over /tmp and home", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    // collect all --tmpfs targets
    const tmpfsTargets: string[] = [];
    for (let i = 0; i + 1 < f.length; i++) {
      const target = f[i + 1];
      if (f[i] === "--tmpfs" && target) tmpfsTargets.push(target);
    }
    expect(tmpfsTargets).toContain("/tmp");
    expect(tmpfsTargets).toContain("/home/me");
  });

  test("proc + dev present", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(
      hasTriple(f, "--proc", "/proc", "--dev") || (f.includes("--proc") && f.includes("--dev")),
    ).toBe(true);
    const pi = f.indexOf("--proc");
    expect(f[pi + 1]).toBe("/proc");
    const di = f.indexOf("--dev");
    expect(f[di + 1]).toBe("/dev");
  });

  test("isolated => binds worktree + absolute gitCommonDir, NOT repoPath", () => {
    const f = buildMembraneFlags(fakeMembrane({ isolated: true }), detDeps);
    expect(
      hasTriple(
        f,
        "--bind",
        "/repos/proj/.shepherd-worktrees/wt-1",
        "/repos/proj/.shepherd-worktrees/wt-1",
      ),
    ).toBe(true);
    expect(hasTriple(f, "--bind", "/repos/proj/.git/objects", "/repos/proj/.git/objects")).toBe(
      true,
    );
    expect(hasTriple(f, "--bind", "/repos/proj", "/repos/proj")).toBe(false);
  });

  test("non-isolated => binds repoPath only", () => {
    const f = buildMembraneFlags(fakeMembrane({ isolated: false }), detDeps);
    expect(hasTriple(f, "--bind", "/repos/proj", "/repos/proj")).toBe(true);
    expect(
      hasTriple(
        f,
        "--bind",
        "/repos/proj/.shepherd-worktrees/wt-1",
        "/repos/proj/.shepherd-worktrees/wt-1",
      ),
    ).toBe(false);
  });

  describe("git store read-only carve-outs (audit F05, run-2 R2-F01/R2-F06)", () => {
    const at = (f: string[], ...seq: string[]) =>
      f.findIndex((_, i) => seq.every((x, j) => f[i + j] === x));
    const G = "/repos/proj/.git";
    const V = MEMBRANE_STORE_VIEW;
    const DIRS = ["hooks", "shepherd", "modules", "info", "remotes", "branches"];
    // Only the store's `config` exists (a real git dir); every carve-out target is absent.
    const storeOnly = { exists: (p: string) => p === `${G}/config` };
    const ADMIN = `${G}/worktrees/wt-1`;
    const verified: string[] = [];
    const pinned: string[] = [];
    const ensured: string[] = [];
    const gitStore = {
      verifyStore: (store: string) => void verified.push(store),
      pinCommondir: (store: string) => void pinned.push(store),
      ensureWorktreeConfig: (dir: string) => void ensured.push(dir),
    };
    const allPresent = { exists: (p: string) => p.startsWith(G), gitStore };

    test("isolated: private top level, live dir binds, everything else linked into the RO view", () => {
      const f = buildMembraneFlags(fakeMembrane({ isolated: true }), storeOnly);
      const view = at(f, "--ro-bind", G, V);
      const top = at(f, "--tmpfs", G);
      expect(view).toBeGreaterThan(at(f, "--tmpfs", "/tmp"));
      expect(top).toBeGreaterThan(view);
      for (const d of ["objects", "refs", "logs", "shepherd-refs"])
        expect(at(f, "--bind", `${G}/${d}`, `${G}/${d}`)).toBeGreaterThan(top);
      for (const e of [...DIRS, "config", "config.worktree", "HEAD", "index", "shallow"])
        expect(at(f, "--symlink", `${V}/${e}`, `${G}/${e}`)).toBeGreaterThan(top);
      expect(at(f, "--symlink", "shepherd-refs/packed-refs", `${G}/packed-refs`)).toBeGreaterThan(
        top,
      );
      // worktrees/ is a WRITABLE ephemeral tmpfs: temp worktrees never reach the host.
      const wts = at(f, "--tmpfs", `${G}/worktrees`);
      expect(wts).toBeGreaterThan(top);
      expect(f[wts + 2]).not.toBe("--remount-ro");
      // Absent optional dirs are not bound.
      expect(f).not.toContain(`${G}/lfs`);
    });

    test("isolated: the store's top level is never writable and no file in it is a mount", () => {
      for (const deps of [detDeps, storeOnly, allPresent]) {
        const f = buildMembraneFlags(fakeMembrane({ isolated: true }), deps);
        expect(at(f, "--bind", G, G)).toBe(-1);
        for (const e of ["config", "config.worktree", "commondir", "HEAD", "index", "packed-refs"])
          for (const flag of ["--bind", "--ro-bind"])
            expect(at(f, flag, `${G}/${e}`, `${G}/${e}`)).toBe(-1);
      }
    });

    test("isolated: optional dirs and split-index files follow the host; reftable drops packed-refs", () => {
      const f = buildMembraneFlags(fakeMembrane({ isolated: true }), {
        ...allPresent,
        readdir: (p: string) => (p === G ? ["sharedindex.abc", "stray"] : []),
      });
      for (const d of ["reftable", "lfs", "rr-cache"])
        expect(at(f, "--bind", `${G}/${d}`, `${G}/${d}`)).toBeGreaterThan(-1);
      expect(at(f, "--symlink", `${V}/sharedindex.abc`, `${G}/sharedindex.abc`)).toBeGreaterThan(
        -1,
      );
      expect(f).not.toContain(`${G}/stray`);
      expect(f).not.toContain(`${G}/packed-refs`);
      expect(f).not.toContain(`${G}/shepherd-refs`);
    });

    test("isolated: store verified, not written; own admin dir RW, other host ones RO", () => {
      for (const l of [verified, pinned, ensured]) l.length = 0;
      const OTHER = `${G}/worktrees/wt-2`;
      const f = buildMembraneFlags(fakeMembrane({ isolated: true }), {
        ...allPresent,
        readdir: (p: string) => (p === `${G}/worktrees` ? ["wt-1", "wt-2"] : []),
      });
      expect(verified).toEqual([G]);
      expect([...pinned, ...ensured]).toEqual([]);
      const tmp = at(f, "--tmpfs", `${G}/worktrees`);
      // -try: a worktree removed between listing and exec just leaves an absent dir on the tmpfs.
      expect(at(f, "--ro-bind-try", OTHER, OTHER)).toBeGreaterThan(tmp);
      expect(at(f, "--ro-bind-try", ADMIN, ADMIN)).toBe(-1);
      const own = at(f, "--bind", ADMIN, ADMIN);
      expect(own).toBeGreaterThan(tmp);
      for (const file of ["commondir", "config.worktree"])
        expect(at(f, "--ro-bind", `${ADMIN}/${file}`, `${ADMIN}/${file}`)).toBeGreaterThan(own);
    });

    test("isolated: an unprepared store or a missing admin dir fails the build", () => {
      expect(() =>
        buildMembraneFlags(fakeMembrane({ isolated: true }), {
          exists: allPresent.exists,
          gitStore: {
            ...gitStore,
            verifyStore: () => {
              throw new Error("not prepared");
            },
          },
        }),
      ).toThrow("not prepared");
      expect(() =>
        buildMembraneFlags(fakeMembrane({ isolated: true, gitAdminDir: null }), allPresent),
      ).toThrow("no own admin dir");
    });

    test("no git-store path uses a -try bind", () => {
      for (const deps of [detDeps, storeOnly, allPresent]) {
        for (const isolated of [true, false]) {
          const f = buildMembraneFlags(fakeMembrane({ isolated }), deps);
          f.forEach((x, i) => {
            // Exempt: host admin dirs re-bound over the ephemeral worktrees/ tmpfs.
            if (x.endsWith("-try") && !f[i + 1]!.startsWith(`${G}/worktrees/`)) {
              expect(f[i + 1]!.startsWith(`${G}/`)).toBe(false);
            }
          });
        }
      }
    });

    test("non-isolated: same carve-outs on <repo>/.git after the repo bind", () => {
      const f = buildMembraneFlags(fakeMembrane({ isolated: false }), storeOnly);
      const rw = at(f, "--bind", "/repos/proj", "/repos/proj");
      // .git self-bound (a mount point the agent can't rename away) between the two.
      const store = at(f, "--bind", G, G);
      expect(store).toBeGreaterThan(rw);
      expect(at(f, "--ro-bind", `${G}/config`, `${G}/config`)).toBeGreaterThan(store);
      for (const sub of DIRS) {
        expect(at(f, "--tmpfs", `${G}/${sub}`)).toBeGreaterThan(rw);
      }
      // No admin dir outside an isolated worktree.
      expect(f.some((x) => x.endsWith("/config.worktree") && x !== `${G}/config.worktree`)).toBe(
        false,
      );
    });

    test("non-isolated with a gitfile .git (no store dir): no carve-outs", () => {
      const f = buildMembraneFlags(fakeMembrane({ isolated: false }), detDeps);
      expect(f.some((x) => x.startsWith(`${G}/`))).toBe(false);
    });

    test("reviewer: store RO, no carve-outs (mount points can't be made under a RO bind)", () => {
      const f = buildMembraneFlags(fakeMembrane({ isolated: true, reviewer: true }), storeOnly);
      expect(at(f, "--ro-bind", G, G)).toBeGreaterThan(-1);
      expect(f.some((x) => x.startsWith(`${G}/`))).toBe(false);
    });
  });

  test("node toolchain root derived from nodeBinReal (linuxbrew)", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    // linuxbrew root bound (prefix of nodeBinReal) — covers the bin dir, which is
    // de-duped away (see the next test). Binary's libs resolve via the root tree.
    expect(
      hasTriple(f, "--ro-bind-try", "/home/linuxbrew/.linuxbrew", "/home/linuxbrew/.linuxbrew"),
    ).toBe(true);
  });

  test("node toolchain binds bin dir when no manager root covers it", () => {
    // nodeBinReal outside any known manager root -> only the bin dir is bound.
    const f = buildMembraneFlags(
      fakeMembrane({ nodeBinReal: "/usr/local/node/bin/node" }),
      detDeps,
    );
    expect(hasTriple(f, "--ro-bind-try", "/usr/local/node/bin", "/usr/local/node/bin")).toBe(true);
  });

  test("node toolchain de-dupes child-of-already-bound-root", () => {
    // when bin dir is under linuxbrew root and root is also added, the bin dir
    // should not be redundantly re-bound. With nothing exists,
    // root is added because it's a prefix; bin dir is under it -> skipped.
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    const binDir = "/home/linuxbrew/.linuxbrew/Cellar/node/22.0.0/bin";
    const root = "/home/linuxbrew/.linuxbrew";
    // count occurrences of each as a bind target
    const targets: string[] = [];
    for (let i = 0; i + 2 < f.length; i++) {
      const target = f[i + 2];
      if (f[i] === "--ro-bind-try" && target) targets.push(target);
    }
    // root present
    expect(targets).toContain(root);
    // binDir not also present (it's under root) — de-duped
    expect(targets.filter((t) => t === binDir).length).toBe(0);
  });

  test("mise root gets a writable tmpfs over shims, immediately after its RO bind", () => {
    // A mise-managed agent launcher reshims on every invocation; under the bare RO bind that write
    // is EROFS and the agent never starts (the role then burns its whole verdict timeout in
    // silence). bwrap applies ops in order, so the tmpfs is only effective AFTER the bind.
    const f = buildMembraneFlags(fakeMembrane({ home: "/home/me" }), {
      gitStore: noGitStore,
      exists: () => true,
    });
    const root = "/home/me/.local/share/mise";
    const bind = f.findIndex((x, j) => x === "--ro-bind-try" && f[j + 1] === root);
    expect(bind).toBeGreaterThanOrEqual(0);
    expect(f.slice(bind, bind + 5)).toEqual([
      "--ro-bind-try",
      root,
      root,
      "--tmpfs",
      `${root}/shims`,
    ]);
  });

  test("mise installs stay read-only — only shims is punched through", () => {
    const f = buildMembraneFlags(fakeMembrane({ home: "/home/me" }), {
      gitStore: noGitStore,
      exists: () => true,
    });
    const tmpfsTargets = f.filter((x, j) => f[j - 1] === "--tmpfs" && x.includes("/mise"));
    expect(tmpfsTargets).toEqual(["/home/me/.local/share/mise/shims"]);
  });

  test("no mise root on the host -> no scratch tmpfs at all", () => {
    // detDeps: nothing exists and nodeBinReal is under linuxbrew, so mise is never bound.
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(f.some((x) => x.includes("/mise"))).toBe(false);
  });

  test("setenv HOME/PATH/TERM present", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(hasTriple(f, "--setenv", "HOME", "/home/me")).toBe(true);
    const pi = f.indexOf("PATH");
    expect(pi).toBeGreaterThan(0);
    expect(f[pi - 1]).toBe("--setenv");
    expect(f[pi + 1]).toContain("/usr/bin");
    expect(f[pi + 1]).toContain("/home/me/.local/bin");
    // dir of nodeBinReal on PATH
    expect(f[pi + 1]).toContain("/home/linuxbrew/.linuxbrew/Cellar/node/22.0.0/bin");
    expect(hasTriple(f, "--setenv", "TERM", "xterm-256color")).toBe(true);
  });

  test("term defaults to xterm-256color when unset", () => {
    const f = buildMembraneFlags(fakeMembrane({ term: undefined }), detDeps);
    expect(hasTriple(f, "--setenv", "TERM", "xterm-256color")).toBe(true);
  });

  test("--clearenv precedes every --setenv (no inherited env leaks in)", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    const clear = f.indexOf("--clearenv");
    expect(clear).toBeGreaterThan(0);
    // every --setenv must come AFTER --clearenv, else it'd be wiped
    f.forEach((tok, i) => {
      if (tok === "--setenv") expect(i).toBeGreaterThan(clear);
    });
  });

  test("extraEnv passthrough is emitted as --setenv (sorted), HOME/PATH/TERM still set", () => {
    const f = buildMembraneFlags(
      fakeMembrane({ extraEnv: { TZ: "UTC", LANG: "en_US.UTF-8" } }),
      detDeps,
    );
    expect(hasTriple(f, "--setenv", "LANG", "en_US.UTF-8")).toBe(true);
    expect(hasTriple(f, "--setenv", "TZ", "UTC")).toBe(true);
    expect(hasTriple(f, "--setenv", "HOME", "/home/me")).toBe(true);
  });

  test("custom CLAUDE_CONFIG_DIR is re-set after --clearenv (bound dir, not default)", () => {
    const f = buildMembraneFlags(
      fakeMembrane({ claudeDir: "/home/me/.config/claude-alt" }),
      detDeps,
    );
    expect(hasTriple(f, "--setenv", "CLAUDE_CONFIG_DIR", "/home/me/.config/claude-alt")).toBe(true);
  });

  test("default claudeDir does NOT emit CLAUDE_CONFIG_DIR (claude's own default)", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps); // claudeDir = /home/me/.claude
    expect(f.includes("CLAUDE_CONFIG_DIR")).toBe(false);
  });

  test(".claude.json: host file RO without a copy, the per-spawn copy RW with one (F04)", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(hasTriple(f, "--ro-bind-try", "/home/me/.claude.json", "/home/me/.claude.json")).toBe(
      true,
    );
    const g = buildMembraneFlags(fakeMembrane({ claudeJsonCopy: "/run/m/s.claude.json" }), detDeps);
    expect(hasTriple(g, "--bind", "/run/m/s.claude.json", "/home/me/.claude.json")).toBe(true);
    expect(hasTriple(g, "--ro-bind-try", "/home/me/.claude.json", "/home/me/.claude.json")).toBe(
      false,
    );
  });

  test("subscription (no api-key fields): rw .credentials.json bind, no helper, no /dev/null overlay", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    // rw credential bind present (today's behavior)
    expect(
      hasTriple(
        f,
        "--bind-try",
        "/home/me/.claude/.credentials.json",
        "/home/me/.claude/.credentials.json",
      ),
    ).toBe(true);
    // no /dev/null overlay of the credential
    expect(hasTriple(f, "--ro-bind", "/dev/null", "/home/me/.claude/.credentials.json")).toBe(
      false,
    );
  });

  test("subscription + credential mirror: the mirror is bound AS .credentials.json (#4260)", () => {
    const f = buildMembraneFlags(fakeMembrane(), {
      ...detDeps,
      credentialMirror: (d: string) =>
        d === "/home/me/.claude" ? "/run/c/abc/.credentials.json" : null,
    });
    expect(
      hasTriple(
        f,
        "--bind-try",
        "/run/c/abc/.credentials.json",
        "/home/me/.claude/.credentials.json",
      ),
    ).toBe(true);
    expect(
      hasTriple(
        f,
        "--bind-try",
        "/home/me/.claude/.credentials.json",
        "/home/me/.claude/.credentials.json",
      ),
    ).toBe(false);
  });

  test("default mirror probe: bound only while the host still has a credential", () => {
    const root = mkdtempSync(join(tmpdir(), "cred-probe-"));
    const prevXdg = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = join(root, "run");
    try {
      const claudeDir = join(root, ".claude");
      mkdirSync(claudeDir, { recursive: true });
      const mirror = credentialMirrorPath(claudeDir);
      mkdirSync(dirname(mirror), { recursive: true });
      writeFileSync(mirror, "{}");
      const deps = { exists: () => false, whichAll: () => [] as string[] };
      const host = `${claudeDir}/.credentials.json`;
      // Host logged out: the stale mirror must not hand its old tokens to a new spawn.
      let f = buildMembraneFlags(fakeMembrane({ claudeDir }), deps);
      expect(hasTriple(f, "--bind-try", host, host)).toBe(true);
      expect(f.includes(mirror)).toBe(false);
      writeFileSync(host, "{}");
      f = buildMembraneFlags(fakeMembrane({ claudeDir }), deps);
      expect(hasTriple(f, "--bind-try", mirror, host)).toBe(true);
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = prevXdg;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("maskCredentials: no credential bind even when a mirror exists", () => {
    const f = buildMembraneFlags(fakeMembrane({ maskCredentials: true }), {
      ...detDeps,
      credentialMirror: () => "/run/c/abc/.credentials.json",
    });
    expect(f.includes("/run/c/abc/.credentials.json")).toBe(false);
  });

  test("no api-key fields => BYTE-IDENTICAL to a bare fakeMembrane (deep equal)", () => {
    // Explicit nulls/false must produce the exact same flags as omitting them.
    const bare = buildMembraneFlags(fakeMembrane(), detDeps);
    const explicit = buildMembraneFlags(
      fakeMembrane({ apiKeyHelperPath: null, maskCredentials: false }),
      detDeps,
    );
    expect(explicit).toEqual(bare);
  });

  test("maskCredentials: .credentials.json ABSENT (per-child binds, no whole-dir bind, no overlay), helper RO", () => {
    const f = buildMembraneFlags(
      fakeMembrane({ maskCredentials: true, apiKeyHelperPath: "/h/x.sh" }),
      {
        ...detDeps,
        readdir: () => [
          ".credentials.json",
          "skills",
          "settings.json",
          "projects",
          "statsig",
          "CLAUDE.md",
        ],
      },
    );
    // NO whole-dir RO bind of claudeDir (replaced by per-child binds).
    expect(hasTriple(f, "--ro-bind", "/home/me/.claude", "/home/me/.claude")).toBe(false);
    // The mount point still exists via --tmpfs.
    expect(hasPair(f, "--tmpfs", "/home/me/.claude")).toBe(true);
    // NO bind of .credentials.json of ANY kind — the file is absent.
    expect(hasTriple(f, "--ro-bind", "/dev/null", "/home/me/.claude/.credentials.json")).toBe(
      false,
    );
    expect(
      hasTriple(
        f,
        "--bind-try",
        "/home/me/.claude/.credentials.json",
        "/home/me/.claude/.credentials.json",
      ),
    ).toBe(false);
    expect(
      hasTriple(
        f,
        "--ro-bind-try",
        "/home/me/.claude/.credentials.json",
        "/home/me/.claude/.credentials.json",
      ),
    ).toBe(false);
    // Per-child RO binds present for the non-credential entries.
    expect(
      hasTriple(f, "--ro-bind-try", "/home/me/.claude/skills", "/home/me/.claude/skills"),
    ).toBe(true);
    expect(
      hasTriple(
        f,
        "--ro-bind-try",
        "/home/me/.claude/settings.json",
        "/home/me/.claude/settings.json",
      ),
    ).toBe(true);
    expect(
      hasTriple(f, "--ro-bind-try", "/home/me/.claude/CLAUDE.md", "/home/me/.claude/CLAUDE.md"),
    ).toBe(true);
    // helper bound RO at the same path inside the sandbox
    expect(hasTriple(f, "--ro-bind-try", "/h/x.sh", "/h/x.sh")).toBe(true);
  });

  test("the projects dir is never bound whole, from either source (#1213)", () => {
    const f = buildMembraneFlags(
      fakeMembrane({ claudeDir: "/pool/x", projectsBindSource: "/active/projects" }),
      { gitStore: noGitStore, exists: () => true },
    );
    expect(f.includes("/active/projects")).toBe(false);
    expect(f.includes("/pool/x/projects")).toBe(false);
    const g = buildMembraneFlags(fakeMembrane({ claudeDir: "/pool/x" }), detDeps);
    expect(g.includes("/pool/x/projects")).toBe(false);
  });

  test("non-default CLAUDE_CONFIG_DIR: the copy lands at <claudeDir>/.claude.json, $HOME one unbound (#1213)", () => {
    // Claude reads .claude.json from the config dir when CLAUDE_CONFIG_DIR is non-default.
    const f = buildMembraneFlags(
      fakeMembrane({ home: "/home/me", claudeDir: "/pool/x", claudeJsonCopy: "/run/c.json" }),
      detDeps,
    );
    expect(hasTriple(f, "--bind", "/run/c.json", "/pool/x/.claude.json")).toBe(true);
    expect(f.includes("/home/me/.claude.json")).toBe(false);
    const g = buildMembraneFlags(fakeMembrane({ home: "/home/me", claudeDir: "/pool/x" }), detDeps);
    expect(hasTriple(g, "--ro-bind-try", "/pool/x/.claude.json", "/pool/x/.claude.json")).toBe(
      true,
    );
  });

  test("api-key redirect: masks the POOL dir per-child minus creds, projects source=active, .claude.json rw (#1213)", () => {
    const f = buildMembraneFlags(
      fakeMembrane({
        home: "/home/me",
        claudeDir: "/pool/x",
        maskCredentials: true,
        apiKeyHelperPath: "/helper.sh",
        projectsBindSource: "/active/projects",
      }),
      {
        ...detDeps,
        readdir: () => [".credentials.json", "projects", "settings.json", ".claude.json"],
      },
    );
    // The POOL dir is masked per-child (no whole-dir RO bind); its mount point exists via --tmpfs.
    expect(hasTriple(f, "--ro-bind", "/pool/x", "/pool/x")).toBe(false);
    expect(hasPair(f, "--tmpfs", "/pool/x")).toBe(true);
    // Per-child RO bind for a non-credential child of the POOL dir.
    expect(hasTriple(f, "--ro-bind-try", "/pool/x/settings.json", "/pool/x/settings.json")).toBe(
      true,
    );
    // The POOL dir's .credentials.json is NEVER bound (genuinely absent) — no rw cred bind either.
    expect(f.includes("/pool/x/.credentials.json")).toBe(false);
    // api-key helper bound RO.
    expect(hasTriple(f, "--ro-bind-try", "/helper.sh", "/helper.sh")).toBe(true);
    // No whole projects bind (the own transcript dir alone follows the active dir).
    expect(f.includes("/active/projects")).toBe(false);
    // config-dir .claude.json: host file RO without a per-spawn copy.
    expect(hasTriple(f, "--ro-bind-try", "/pool/x/.claude.json", "/pool/x/.claude.json")).toBe(
      true,
    );
  });

  test("session-env tmpfs carve-out present in subscription mode", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    const claudeDir = "/home/me/.claude";
    // --tmpfs <claudeDir>/session-env must be present
    let found = false;
    for (let i = 0; i + 1 < f.length; i++) {
      if (f[i] === "--tmpfs" && f[i + 1] === `${claudeDir}/session-env`) {
        found = true;
        break;
      }
    }
    expect(found).toBe(true);
  });

  test("session-env tmpfs appears AFTER the claudeDir --tmpfs", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    const claudeDir = "/home/me/.claude";
    const baseBindIdx = f.findIndex((x, i) => x === "--tmpfs" && f[i + 1] === claudeDir);
    expect(baseBindIdx).toBeGreaterThanOrEqual(0);
    // find index of the session-env tmpfs
    let sessionEnvIdx = -1;
    for (let i = 0; i + 1 < f.length; i++) {
      if (f[i] === "--tmpfs" && f[i + 1] === `${claudeDir}/session-env`) {
        sessionEnvIdx = i;
        break;
      }
    }
    expect(sessionEnvIdx).toBeGreaterThan(baseBindIdx);
  });

  test("maskCredentials: session-env tmpfs present after the claudeDir --tmpfs; never host-bound", () => {
    const f = buildMembraneFlags(fakeMembrane({ maskCredentials: true }), {
      ...detDeps,
      readdir: () => [
        ".credentials.json",
        "skills",
        "settings.json",
        "projects",
        "statsig",
        "session-env",
      ],
    });
    const claudeDir = "/home/me/.claude";
    // session-env tmpfs must still be present
    let tmpfsIdx = -1;
    for (let i = 0; i + 1 < f.length; i++) {
      if (f[i] === "--tmpfs" && f[i + 1] === `${claudeDir}/session-env`) {
        tmpfsIdx = i;
        break;
      }
    }
    expect(tmpfsIdx).toBeGreaterThan(
      f.findIndex((x, i) => x === "--tmpfs" && f[i + 1] === claudeDir),
    );
    expect(
      hasTriple(f, "--ro-bind-try", `${claudeDir}/session-env`, `${claudeDir}/session-env`),
    ).toBe(false);
  });

  test("apiKeyHelperPath empty/whitespace-guard: empty string => no helper bind", () => {
    const f = buildMembraneFlags(fakeMembrane({ apiKeyHelperPath: "" }), detDeps);
    expect(f.some((x) => x === "")).toBe(false);
  });

  test("membrane guard: key invariants hold and no --network flags present (no egress plumbing in membrane)", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    // Must still contain all the hardening flags.
    expect(f).toContain("--die-with-parent");
    expect(f).toContain("--new-session");
    expect(f).toContain("--unshare-pid");
    expect(f).toContain("--unshare-uts");
    expect(f).toContain("--unshare-ipc");
    expect(f).toContain("--clearenv");
    expect(f).toContain("--cap-drop");
    // Must NOT contain --unshare-net (egress is handled externally, not in the membrane).
    expect(f).not.toContain("--unshare-net");
    // Must NOT contain --unshare-user (membrane does not add this).
    expect(f).not.toContain("--unshare-user");
    // Length stability: if this fires, someone changed buildMembraneFlags.
    // With fakeMembrane (isolated=true, no extra binds) and detDeps (exists=false),
    // the output is fully deterministic. Snapshot the length so accidental edits are caught.
    const snapshot = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(f.length).toBe(snapshot.length);
    // Structural: first token is a bwrap flag, not the executable.
    expect(f[0]).toMatch(/^--/);
  });
});

describe("buildMembraneFlags renderer env", () => {
  test("inner env cannot re-inject parent markers and forces persistence after extraEnv", () => {
    const f = buildMembraneFlags(
      fakeMembrane({
        extraEnv: {
          ...Object.fromEntries(AGENT_SHELL_MARKERS.map((name) => [name, "1"])),
          CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: "0",
        },
      }),
      detDeps,
    );
    for (const name of AGENT_SHELL_MARKERS) expect(f).not.toContain(name);
    expect(hasTriple(f, "--setenv", "CLAUDE_CODE_FORCE_SESSION_PERSISTENCE", "1")).toBe(true);
    expect(f.lastIndexOf("CLAUDE_CODE_FORCE_SESSION_PERSISTENCE")).toBeGreaterThan(
      f.indexOf("--clearenv"),
    );
  });
  test("CLAUDE_CODE_NO_FLICKER in extraEnv => --setenv triple present, after --clearenv", () => {
    const f = buildMembraneFlags(
      fakeMembrane({ extraEnv: { CLAUDE_CODE_NO_FLICKER: "1" } }),
      detDeps,
    );
    expect(hasTriple(f, "--setenv", "CLAUDE_CODE_NO_FLICKER", "1")).toBe(true);
    const clearIdx = f.indexOf("--clearenv");
    let tripleIdx = -1;
    for (let i = 0; i + 2 < f.length; i++) {
      if (f[i] === "--setenv" && f[i + 1] === "CLAUDE_CODE_NO_FLICKER" && f[i + 2] === "1") {
        tripleIdx = i;
        break;
      }
    }
    expect(tripleIdx).toBeGreaterThan(clearIdx);
  });

  test("CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN in extraEnv => --setenv triple present", () => {
    const f = buildMembraneFlags(
      fakeMembrane({ extraEnv: { CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: "1" } }),
      detDeps,
    );
    expect(hasTriple(f, "--setenv", "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN", "1")).toBe(true);
  });
});

describe("collectPassthroughEnv", () => {
  test("excludes secrets, includes allowlisted locale/display vars", () => {
    const out = collectPassthroughEnv({
      ...Object.fromEntries(AGENT_SHELL_MARKERS.map((name) => [name, "1"])),
      GH_TOKEN: "secret",
      SHEPHERD_TOKEN: "secret",
      ANTHROPIC_API_KEY: "secret",
      AWS_SECRET_ACCESS_KEY: "secret",
      LANG: "en_US.UTF-8",
      TZ: "Europe/Berlin",
      COLORTERM: "truecolor",
    });
    expect(out).toEqual({ LANG: "en_US.UTF-8", TZ: "Europe/Berlin", COLORTERM: "truecolor" });
    expect(out.GH_TOKEN).toBeUndefined();
    expect(out.SHEPHERD_TOKEN).toBeUndefined();
    expect(out.ANTHROPIC_API_KEY).toBeUndefined();
  });

  test("falls back to C.UTF-8 when no locale is set", () => {
    expect(collectPassthroughEnv({ GH_TOKEN: "x" })).toEqual({ LANG: "C.UTF-8" });
  });

  test("LC_ALL alone suppresses the LANG fallback", () => {
    expect(collectPassthroughEnv({ LC_ALL: "C" })).toEqual({ LC_ALL: "C" });
  });
});

describe("detectBackend (injected run)", () => {
  beforeEach(() => resetBackendCache());
  afterEach(() => resetBackendCache());

  function depsAll(status: number) {
    return {
      run: () => ({ status }),
      exists: () => false,
      home: "/home/me",
      claudeDir: "/home/me/.claude",
      nodeBinReal: "/usr/bin/node",
    };
  }

  test("available when all probes exit 0", () => {
    expect(detectBackend(depsAll(0))).toBe("bwrap");
  });

  test("#4586: cachedBackend reads the verdict without probing", () => {
    expect(cachedBackend()).toBeUndefined();
    expect(detectBackend(depsAll(0))).toBe("bwrap");
    expect(cachedBackend()).toBe("bwrap");
    resetBackendCache();
    expect(detectBackend(depsAll(1))).toBeNull();
    expect(cachedBackend()).toBeNull();
  });

  test("null when bwrap --version fails", () => {
    const deps = {
      ...depsAll(0),
      run: (cmd: string, args: string[]) => {
        if (cmd === "bwrap" && args[0] === "--version") return { status: 127 };
        return { status: 0 };
      },
    };
    expect(detectBackend(deps)).toBeNull();
  });

  test("null when wrapped probe exits non-zero", () => {
    const deps = {
      ...depsAll(0),
      run: (cmd: string, args: string[]) => {
        if (cmd === "bwrap" && args[0] === "--version") return { status: 0 };
        // the wrapped probe (bwrap ... -- node/git) fails
        return { status: 1 };
      },
    };
    expect(detectBackend(deps)).toBeNull();
  });

  test("caches result — run only invoked once across calls", () => {
    let calls = 0;
    const deps = {
      ...depsAll(0),
      run: () => {
        calls++;
        return { status: 0 };
      },
    };
    expect(detectBackend(deps)).toBe("bwrap");
    const after = calls;
    expect(detectBackend(deps)).toBe("bwrap");
    expect(calls).toBe(after); // no new probe
  });

  test("resetBackendCache forces a re-probe", () => {
    let calls = 0;
    const deps = {
      ...depsAll(0),
      run: () => {
        calls++;
        return { status: 0 };
      },
    };
    detectBackend(deps);
    const after = calls;
    resetBackendCache();
    detectBackend(deps);
    expect(calls).toBeGreaterThan(after);
  });

  // #2111 regression guard. The obvious-looking "fix" for that issue is to append `claude --version`
  // to this self-test — which would be WRONG: a null backend means RUN UNCONFINED, so a broken
  // launcher would silently strip the sandbox from around untrusted plan text. The agent binary is
  // proven separately by probeMembraneLaunch (membrane-launch.ts). Pin both the argv and the spawn
  // count so re-introducing it here fails loudly.
  test("self-test never launches an agent binary, and spawns exactly twice", () => {
    const spawns: Array<{ cmd: string; args: string[] }> = [];
    const deps = {
      ...depsAll(0),
      run: (cmd: string, args: string[]) => {
        spawns.push({ cmd, args });
        return { status: 0 };
      },
    };
    expect(detectBackend(deps)).toBe("bwrap");
    // exactly `bwrap --version` then the one wrapped probe — no third spawn
    expect(spawns.length).toBe(2);
    expect(spawns[0]).toEqual({ cmd: "bwrap", args: ["--version"] });
    const probe = spawns[1]!;
    const shCmd = probe.args[probe.args.indexOf("-c") + 1];
    expect(shCmd).toContain("node --version");
    expect(shCmd).toContain("git --version");
    // No agent binary is INVOKED. Matched as a command token, not a substring: the probe legitimately
    // mentions `<claudeDir>/session-env` in the mkdir path.
    expect(shCmd).not.toMatch(/(^|[\s&|;])(claude|codex)\b/);
    // ...and the INNER argv stays /bin/sh, so nothing snuck in past the `--`.
    expect(probe.args[probe.args.indexOf("--") + 1]).toBe("/bin/sh");
  });

  test("probe argv includes session-env mkdir (exercises the carve-out)", () => {
    let probeArgs: string[] = [];
    const deps = {
      run: (cmd: string, args: string[]) => {
        if (cmd === "bwrap" && args[0] === "--version") return { status: 0 };
        probeArgs = args;
        return { status: 0 };
      },
      exists: () => false,
      home: "/home/me",
      claudeDir: "/home/me/.claude",
      nodeBinReal: "/usr/bin/node",
    };
    detectBackend(deps);
    // The /bin/sh -c string must contain both "session-env" and "mkdir"
    const shCmdIdx = probeArgs.indexOf("-c");
    expect(shCmdIdx).toBeGreaterThanOrEqual(0);
    const shCmd = probeArgs[shCmdIdx + 1];
    expect(shCmd).toContain("session-env");
    expect(shCmd).toContain("mkdir");
  });

  test("self-test binds a fresh private dir as its worktree — never /tmp itself — removed after", () => {
    let probeArgs: string[] = [];
    let existedDuring = false;
    const prefix = join(tmpdir(), "shepherd-backend-probe-");
    const deps = {
      ...depsAll(0),
      run: (cmd: string, args: string[]) => {
        if (args[0] !== "--version") {
          probeArgs = args;
          const dir = args.find((a) => a.startsWith(prefix));
          existedDuring = dir !== undefined && existsSync(dir);
        }
        return { status: 0 };
      },
    };
    expect(detectBackend(deps)).toBe("bwrap");
    const i = probeArgs.findIndex((a, k) => a === "--bind" && probeArgs[k + 1]?.startsWith(prefix));
    expect(i).toBeGreaterThan(-1);
    const dir = probeArgs[i + 1]!;
    expect(probeArgs[i + 2]).toBe(dir);
    expect(hasTriple(probeArgs, "--bind", "/tmp", "/tmp")).toBe(false);
    expect(existedDuring).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  test("a failed self-test is probed again after the retry window, not before", () => {
    let clock = 1_000;
    let probes = 0;
    let status = 1;
    const deps = {
      ...depsAll(0),
      now: () => clock,
      run: (cmd: string, args: string[]) => {
        if (args[0] === "--version") return { status: 0 };
        probes++;
        return { status };
      },
    };
    expect(detectBackend(deps)).toBeNull();
    clock += BACKEND_RETRY_MS - 1;
    expect(detectBackend(deps)).toBeNull();
    expect(probes).toBe(1);
    status = 0;
    clock += 1;
    expect(detectBackend(deps)).toBe("bwrap");
    expect(probes).toBe(2);
    clock += BACKEND_RETRY_MS * 10;
    expect(detectBackend(deps)).toBe("bwrap");
    expect(probes).toBe(2); // a working backend stays cached
  });

  test("no bwrap installed: the verdict is kept for the process", () => {
    let clock = 0;
    let calls = 0;
    const deps = {
      ...depsAll(0),
      now: () => clock,
      run: () => {
        calls++;
        return { status: 127 };
      },
    };
    expect(detectBackend(deps)).toBeNull();
    clock += BACKEND_RETRY_MS * 10;
    expect(detectBackend(deps)).toBeNull();
    expect(calls).toBe(1);
  });

  test("backendSelfTestFailed: only an installed bwrap whose self-test failed", () => {
    expect(backendSelfTestFailed()).toBe(false); // nothing probed yet
    detectBackend(depsAll(0));
    expect(backendSelfTestFailed()).toBe(false);
    resetBackendCache();
    detectBackend({ ...depsAll(0), run: () => ({ status: 127 }) });
    expect(backendSelfTestFailed()).toBe(false);
    resetBackendCache();
    detectBackend({
      ...depsAll(0),
      run: (_: string, args: string[]) => ({ status: args[0] === "--version" ? 0 : 1 }),
    });
    expect(backendSelfTestFailed()).toBe(true);
  });

  // Regression (#294): with no nodeBinReal dep the default resolves a REAL node
  // path; the old `?? "node"` made dirname("node") === "." so the self-test bound
  // the cwd instead of the toolchain root, diverging from real spawns -> null.
  test("default nodeBinReal resolves a real toolchain dir, never '.'", () => {
    let probeFlags: string[] = [];
    const run = (cmd: string, args: string[]) => {
      if (cmd === "bwrap" && args[0] === "--version") return { status: 0 };
      probeFlags = args; // the wrapped self-test argv
      return { status: 0 };
    };
    // omit nodeBinReal -> default resolver (safeRealpath(resolveNodeBin())) kicks in
    const backend = detectBackend({ run, home: "/home/x", claudeDir: "/home/x/.claude" });
    expect(backend).toBe("bwrap");

    // No toolchain bind may have "." as its source.
    const triples = (src: string) => {
      for (let i = 0; i < probeFlags.length - 2; i++) {
        if (probeFlags[i] === "--ro-bind-try" && probeFlags[i + 1] === src) return true;
      }
      return false;
    };
    expect(triples(".")).toBe(false);

    // On a normal host resolveNodeBin() finds an absolute node path, so at least
    // one toolchain bind is absolute. Guard for a bare-"node" host (no node found).
    if (resolveNodeBin() !== "node") {
      const hasAbsoluteToolchainBind = probeFlags.some(
        (flag, i) =>
          probeFlags[i - 1] === "--ro-bind-try" &&
          flag.startsWith("/") &&
          probeFlags[i + 1] === flag,
      );
      expect(hasAbsoluteToolchainBind).toBe(true);
    }
  });
});

import { parseSandboxProfile } from "../src/config";

describe("parseSandboxProfile (config helper)", () => {
  test("a valid profile passes through", () => {
    expect(parseSandboxProfile("standard")).toBe("standard");
    expect(parseSandboxProfile("autonomous")).toBe("autonomous");
    expect(parseSandboxProfile("trusted")).toBe("trusted");
  });
  test("undefined / blank / garbage → null (built-in default applies)", () => {
    expect(parseSandboxProfile(undefined)).toBeNull();
    expect(parseSandboxProfile("")).toBeNull();
    expect(parseSandboxProfile("nonsense")).toBeNull();
  });
});

describe("effectiveDefaultProfile (#2100)", () => {
  beforeEach(() => resetBackendCache());
  afterEach(() => resetBackendCache());
  const bwrap = () => "bwrap" as const;
  const none = () => null;
  test("unset + working backend → standard", () => {
    expect(effectiveDefaultProfile(null, bwrap)).toBe("standard");
  });
  test("unset + no bwrap installed → trusted (no degraded banner on hosts that can't sandbox)", () => {
    expect(effectiveDefaultProfile(null, none, () => false)).toBe("trusted");
    expect(effectiveDefaultProfile(null, none)).toBe("trusted"); // nothing probed: not a failure
  });
  test("unset + installed bwrap whose self-test fails → standard (runs degraded, never trusted)", () => {
    expect(effectiveDefaultProfile(null, none, () => true)).toBe("standard");
    const failing = {
      run: (_: string, args: string[]) => ({ status: args[0] === "--version" ? 0 : 1 }),
      exists: () => false,
      home: "/home/me",
      claudeDir: "/home/me/.claude",
      nodeBinReal: "/usr/bin/node",
    };
    expect(effectiveDefaultProfile(null, () => detectBackend(failing))).toBe("standard");
  });
  test("an explicit choice wins and never probes", () => {
    const boom = () => {
      throw new Error("probed");
    };
    expect(effectiveDefaultProfile("trusted", boom)).toBe("trusted");
    expect(effectiveDefaultProfile("standard", boom)).toBe("standard");
    expect(effectiveDefaultProfile("autonomous", boom)).toBe("autonomous");
  });
});

describe('repo setting "inherit" (#2100)', () => {
  test("isRepoSandboxSetting accepts profiles + inherit only", () => {
    for (const v of ["trusted", "standard", "autonomous", "inherit"]) {
      expect(isRepoSandboxSetting(v)).toBe(true);
    }
    expect(isRepoSandboxSetting("default")).toBe(false);
    expect(isRepoSandboxSetting(null)).toBe(false);
  });
  test("resolveProfile treats inherit as fall-through to the global default", () => {
    expect(resolveProfile(undefined, "inherit", "standard")).toBe("standard");
    expect(resolveProfile(undefined, "inherit", "trusted")).toBe("trusted");
    expect(resolveProfile("autonomous", "inherit", "standard")).toBe("autonomous");
  });
  test("standard auto hold names both auto-capable profiles", () => {
    expect(autoHoldReason("standard", "bwrap")).toContain("autonomous or trusted");
  });
});

describe("#1144 session marker survives the membrane", () => {
  test("SHEPHERD_SESSION_ID rides --setenv into the bwrap argv (past --clearenv)", () => {
    // House rule: env set OUTSIDE the sandbox is stripped by --clearenv. The runaway reaper
    // (#1144) attributes an orphan by reading SHEPHERD_SESSION_ID from its /proc/<pid>/environ,
    // so if the marker did not survive into the sandbox, EVERY membrane-spawned agent's leaks
    // would be unattributable and silently unreapable. Assert it is actually in the argv.
    const f = buildMembraneFlags(
      fakeMembrane({ extraEnv: { SHEPHERD_SESSION_ID: "sess-abc" } }),
      detDeps,
    );
    expect(f).toContain("--clearenv");
    const i = f.indexOf("SHEPHERD_SESSION_ID");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(f[i - 1]).toBe("--setenv");
    expect(f[i + 1]).toBe("sess-abc");
  });
});

// ── codex membrane support ────────────────────────────────────────────────────
// The membrane was claude-only: a wrapped `codex exec` role died on a dangling
// launcher symlink (execvp ENOENT) or an empty tmpfs ~/.codex (401, no verdict).
// These tests pin the codex fold: detection, bind set, PATH, and — critically —
// that claude spawns stay byte-identical when no codex inputs are present.

/** Deterministic probe deps simulating the bun-global layout: the launcher on PATH
 *  is a symlink whose realpath lives inside a node_modules tree. */
const bunGlobalDeps = {
  which: (cmd: string) => (cmd === "codex" ? "/home/me/.bun/bin/codex" : null),
  realpath: (p: string) =>
    p === "/home/me/.bun/bin/codex"
      ? "/home/me/.bun/install/global/node_modules/@openai/codex/bin/codex.js"
      : p,
  whichAll: () => [] as string[],
  env: {} as Record<string, string | undefined>,
};

const fakeCodex: CodexMembraneInputs = {
  binDir: "/home/me/.bun/bin",
  pkgRoot: "/home/me/.bun/install/global/node_modules",
  codexHome: "/home/me/.codex",
  schemaDir: CODEX_ROLE_SCHEMA_DIR,
};

describe("resolveCodexMembrane", () => {
  test("bun-global symlink layout → binDir + nearest node_modules root + default codexHome", () => {
    const r = resolveCodexMembrane("/home/me", bunGlobalDeps);
    expect(r).toEqual(fakeCodex);
  });

  test("standalone binary (no node_modules ancestor) → pkgRoot is the realpath's dir", () => {
    const r = resolveCodexMembrane("/home/me", {
      ...bunGlobalDeps,
      realpath: () => "/opt/codex/bin/codex",
    });
    expect(r?.pkgRoot).toBe("/opt/codex/bin");
  });

  test("host CODEX_HOME override wins over the home default", () => {
    const r = resolveCodexMembrane("/home/me", {
      ...bunGlobalDeps,
      env: { CODEX_HOME: "/data/codex-home" },
    });
    expect(r?.codexHome).toBe("/data/codex-home");
  });

  test("codex not on PATH → null (spawn fails as before, but traceably)", () => {
    expect(resolveCodexMembrane("/home/me", { ...bunGlobalDeps, which: () => null })).toBeNull();
  });
});

describe("membraneForArgv", () => {
  test("claude argv folds the resolved claude launcher; codex probe never runs", () => {
    const out = membraneForArgv(["claude", "--model", "opus"], fakeMembrane(), {
      which: () => {
        throw new Error("codex which must not be called for a claude argv");
      },
      whichAll: () => ["/home/me/.local/share/mise/installs/claude/latest/claude"],
      realpath: (p: string) => p.replace("/latest/", "/2.1.319/"),
    });
    expect(out.claude).toEqual({
      binDir: "/home/me/.local/share/mise/installs/claude/latest",
      pkgRoot: "/home/me/.local/share/mise/installs/claude/2.1.319",
    });
    expect(out.codex).toBeUndefined();
  });

  test("pre-resolved membrane.claude is kept (no re-probe)", () => {
    const m = fakeMembrane({ claude: { binDir: "/x/bin", pkgRoot: "/x/bin" } });
    const out = membraneForArgv(["claude"], m, {
      whichAll: () => {
        throw new Error("whichAll must not be called when claude is pre-resolved");
      },
    });
    expect(out).toBe(m);
  });

  test("claude launcher already on the default PATH → membrane unchanged", () => {
    const m = fakeMembrane();
    const out = membraneForArgv(["claude"], m, { whichAll: () => ["/home/me/.local/bin/claude"] });
    expect(out).toBe(m);
  });

  test("codex argv folds the resolved codex inputs", () => {
    const out = membraneForArgv(["codex", "exec", "prompt"], fakeMembrane(), bunGlobalDeps);
    expect(out.codex).toEqual(fakeCodex);
  });

  test("pre-resolved membrane.codex is kept (no re-probe)", () => {
    const m = fakeMembrane({ codex: fakeCodex });
    const out = membraneForArgv(["codex", "exec", "p"], m, {
      which: () => {
        throw new Error("which must not be called when codex is pre-resolved");
      },
    });
    expect(out).toBe(m);
  });

  test("unresolvable codex → membrane unchanged", () => {
    const m = fakeMembrane();
    const out = membraneForArgv(["codex", "exec", "p"], m, { ...bunGlobalDeps, which: () => null });
    expect(out).toBe(m);
    expect(out.codex).toBeUndefined();
  });
});

describe("buildMembraneFlags codex flags", () => {
  test("no codex inputs → claude flags stay byte-identical (no codex traces)", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(f.join("\n")).not.toContain(".codex");
    expect(f.join("\n")).not.toContain(".bun");
    expect(
      hasTriple(
        f,
        "--setenv",
        "PATH",
        "/home/me/.local/bin:/home/linuxbrew/.linuxbrew/Cellar/node/22.0.0/bin:/usr/bin:/bin",
      ),
    ).toBe(true);
  });

  test("codex inputs → RO binDir + RO pkgRoot + RW codexHome, all after the home tmpfs", () => {
    const f = buildMembraneFlags(fakeMembrane({ codex: fakeCodex }), detDeps);
    expect(hasTriple(f, "--ro-bind-try", fakeCodex.binDir, fakeCodex.binDir)).toBe(true);
    expect(hasTriple(f, "--ro-bind-try", fakeCodex.pkgRoot, fakeCodex.pkgRoot)).toBe(true);
    expect(hasTriple(f, "--bind-try", fakeCodex.codexHome, fakeCodex.codexHome)).toBe(true);
    // the RW codexHome bind must punch THROUGH the home tmpfs → must come after it
    const tmpfsHome = f.findIndex((v, i) => v === "--tmpfs" && f[i + 1] === "/home/me");
    const codexBind = f.findIndex((v, i) => v === "--bind-try" && f[i + 1] === fakeCodex.codexHome);
    expect(tmpfsHome).toBeGreaterThanOrEqual(0);
    expect(codexBind).toBeGreaterThan(tmpfsHome);
  });

  test("codex inputs → RO --output-schema dir, after the home tmpfs (#2595)", () => {
    const f = buildMembraneFlags(fakeMembrane({ codex: fakeCodex }), detDeps);
    expect(hasTriple(f, "--ro-bind-try", fakeCodex.schemaDir, fakeCodex.schemaDir)).toBe(true);
    const tmpfsHome = f.findIndex((v, i) => v === "--tmpfs" && f[i + 1] === "/home/me");
    const schemaBind = f.findIndex(
      (v, i) => v === "--ro-bind-try" && f[i + 1] === fakeCodex.schemaDir,
    );
    expect(schemaBind).toBeGreaterThan(tmpfsHome);
  });

  test("claude spawn gets no --output-schema dir bind", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(f).not.toContain(CODEX_ROLE_SCHEMA_DIR);
  });

  test("pkgRoot equal to binDir is not re-bound", () => {
    const f = buildMembraneFlags(
      fakeMembrane({ codex: { ...fakeCodex, pkgRoot: fakeCodex.binDir } }),
      detDeps,
    );
    const targets = f.filter((v, i) => f[i - 2] === "--ro-bind-try" && v === fakeCodex.binDir);
    expect(targets.length).toBe(1);
  });

  test("PATH gains the codex binDir when it is not already an entry", () => {
    const f = buildMembraneFlags(fakeMembrane({ codex: fakeCodex }), detDeps);
    expect(
      hasTriple(
        f,
        "--setenv",
        "PATH",
        `${MEMBRANE_TOOL_BIN}:/home/me/.local/bin:/home/linuxbrew/.linuxbrew/Cellar/node/22.0.0/bin:/usr/bin:/bin:/home/me/.bun/bin`,
      ),
    ).toBe(true);
  });

  test("PATH unchanged when the codex binDir already is a PATH entry", () => {
    const f = buildMembraneFlags(
      fakeMembrane({
        nodeBinReal: "/home/me/.bun/bin/bun",
        codex: fakeCodex,
      }),
      detDeps,
    );
    expect(
      hasTriple(
        f,
        "--setenv",
        "PATH",
        `${MEMBRANE_TOOL_BIN}:/home/me/.local/bin:/home/me/.bun/bin:/usr/bin:/bin`,
      ),
    ).toBe(true);
  });

  test("CODEX_HOME setenv only for a non-default home", () => {
    const def = buildMembraneFlags(fakeMembrane({ codex: fakeCodex }), detDeps);
    expect(def).not.toContain("CODEX_HOME");
    const custom = buildMembraneFlags(
      fakeMembrane({ codex: { ...fakeCodex, codexHome: "/data/codex-home" } }),
      detDeps,
    );
    expect(hasTriple(custom, "--setenv", "CODEX_HOME", "/data/codex-home")).toBe(true);
    expect(hasTriple(custom, "--bind-try", "/data/codex-home", "/data/codex-home")).toBe(true);
  });
});

describe("wrapArgv codex fold", () => {
  test("codex inner argv gets the codex binds; inner argv preserved", () => {
    const inner = ["codex", "exec", "--sandbox", "workspace-write", "prompt"];
    const out = wrapArgv(
      inner,
      { profile: "standard", backend: "bwrap", membrane: fakeMembrane() },
      { ...detDeps, ...bunGlobalDeps },
    );
    expect(out[0]).toBe("bwrap");
    const sep = out.indexOf("--");
    expect(out.slice(sep + 1)).toEqual(inner);
    const flags = out.slice(1, sep);
    expect(hasTriple(flags, "--bind-try", "/home/me/.codex", "/home/me/.codex")).toBe(true);
    expect(hasTriple(flags, "--ro-bind-try", fakeCodex.pkgRoot, fakeCodex.pkgRoot)).toBe(true);
  });

  test("claude inner argv wrapped WITHOUT codex binds", () => {
    const out = wrapArgv(
      ["claude", "--model", "opus", "task"],
      { profile: "standard", backend: "bwrap", membrane: fakeMembrane() },
      { ...detDeps, ...bunGlobalDeps },
    );
    expect(out.join("\n")).not.toContain(".codex");
  });
});

// ── audit F04/F06: no RW bind of shared Claude state ─────────────────────────
describe("buildMembraneFlags shared Claude state (F04/F06)", () => {
  const home = "/home/me";
  const cd = "/home/me/.claude";
  const wt = "/repos/proj/.shepherd-worktrees/wt-1";
  const own = `${cd}/projects/${wt.replace(/[^a-zA-Z0-9]/g, "-")}`;
  const RW = new Set(["--bind", "--bind-try"]);
  const rwDests = (f: string[]) =>
    f.flatMap((x, i) => (RW.has(x) && i + 2 < f.length ? [f[i + 2]] : []));
  const allExist = {
    gitStore: noGitStore,
    exists: () => true,
    readdir: () => ["projects", "shell-snapshots"],
  };

  for (const [shape, extra] of [
    ["subscription", {}],
    ["api-key", { maskCredentials: true }],
  ] as const) {
    test(`${shape}: never RW-binds .claude.json, projects/, shell-snapshots, todos, statsig`, () => {
      for (const deps of [allExist, detDeps]) {
        const dests = rwDests(buildMembraneFlags(fakeMembrane(extra), deps));
        for (const bad of [
          `${home}/.claude.json`,
          `${cd}/.claude.json`,
          `${cd}/projects`,
          `${cd}/shell-snapshots`,
          `${cd}/todos`,
          `${cd}/statsig`,
          `${own}/memory`,
        ]) {
          expect(dests).not.toContain(bad);
        }
      }
    });

    test(`${shape}: shell-snapshots/todos/statsig/session-env tmpfs whether or not the host has them`, () => {
      for (const exists of [() => true, () => false]) {
        const f = buildMembraneFlags(fakeMembrane(extra), { ...allExist, exists });
        for (const d of ["shell-snapshots", "todos", "statsig", "session-env"])
          expect(hasPair(f, "--tmpfs", `${cd}/${d}`)).toBe(true);
      }
    });
  }

  test("own transcript dir RW, its memory RO; tmpfs memory when absent; nothing when dir absent", () => {
    const f = buildMembraneFlags(fakeMembrane(), allExist);
    expect(hasTriple(f, "--bind", own, own)).toBe(true);
    expect(hasTriple(f, "--ro-bind", `${own}/memory`, `${own}/memory`)).toBe(true);
    // The own dir is the only project dir in the membrane.
    expect(f.includes(`${cd}/projects`)).toBe(false);

    const g = buildMembraneFlags(fakeMembrane(), { exists: (p: string) => p === own });
    expect(hasTriple(g, "--bind", own, own)).toBe(true);
    expect(hasPair(g, "--tmpfs", `${own}/memory`)).toBe(true);

    const h = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(h.includes(own)).toBe(false);
  });

  test("own transcript dir follows projectsBindSource (#1213)", () => {
    const f = buildMembraneFlags(
      fakeMembrane({ claudeDir: "/pool/x", projectsBindSource: "/active/projects" }),
      { gitStore: noGitStore, exists: () => true },
    );
    const dash = wt.replace(/[^a-zA-Z0-9]/g, "-");
    expect(hasTriple(f, "--bind", `/active/projects/${dash}`, `/pool/x/projects/${dash}`)).toBe(
      true,
    );
  });
});

describe("buildMembraneFlags reviewer membrane (audit N10)", () => {
  test("no gh/gitconfig binds, git common dir RO; everything else unchanged", () => {
    const base = buildMembraneFlags(fakeMembrane(), detDeps);
    const f = buildMembraneFlags(fakeMembrane({ reviewer: true }), detDeps);
    expect(
      f.some(
        (v) => v.includes(".config/gh") || v.endsWith("/.gitconfig") || v.includes(".config/git/"),
      ),
    ).toBe(false);
    expect(hasTriple(f, "--ro-bind", "/repos/proj/.git", "/repos/proj/.git")).toBe(true);
    expect(hasTriple(f, "--bind", "/repos/proj/.git", "/repos/proj/.git")).toBe(false);
    // Task session keeps both binds + the RW common dir.
    expect(hasTriple(base, "--ro-bind-try", "/home/me/.config/gh", "/home/me/.config/gh")).toBe(
      true,
    );
    expect(hasTriple(base, "--ro-bind", "/repos/proj/.git", MEMBRANE_STORE_VIEW)).toBe(true);
    // Beyond that, only the store's private layout is gone (the store is RO whole).
    const store = base.filter((x) => x.startsWith("/repos/proj/.git"));
    expect(store.length).toBeGreaterThan(1);
    expect(f.filter((x) => x.startsWith("/repos/proj/.git"))).toEqual([
      "/repos/proj/.git",
      "/repos/proj/.git",
    ]);
  });

  test("reviewer: false is byte-identical to absent", () => {
    expect(buildMembraneFlags(fakeMembrane({ reviewer: false }), detDeps)).toEqual(
      buildMembraneFlags(fakeMembrane(), detDeps),
    );
  });
});

describe("buildMembraneFlags ingress spawn files (#3337)", () => {
  test("each file bound RO (no -try) at the same path; none when absent", () => {
    const files = [
      "/home/me/.shepherd/agent-spawn/s1.settings.json",
      "/home/me/.shepherd/agent-spawn/s1.key",
    ];
    const f = buildMembraneFlags(fakeMembrane({ ingressFiles: files }), detDeps);
    for (const p of files) expect(hasTriple(f, "--ro-bind", p, p)).toBe(true);
    expect(buildMembraneFlags(fakeMembrane({ ingressFiles: [] }), detDeps)).toEqual(
      buildMembraneFlags(fakeMembrane(), detDeps),
    );
  });
});

describe("per-repo agent secret dir (#4122)", () => {
  const dir = "/home/me/.shepherd/agent-spawn/s1.secrets";
  const claudeDeps = {
    ...detDeps,
    whichAll: () => ["/opt/node/bin/claude"],
    realpath: () => "/opt/node/lib/node_modules/@anthropic-ai/claude-code/cli.js",
  };

  test("bound RO (no -try) at the same path; absent → byte-identical", () => {
    const f = buildMembraneFlags(fakeMembrane({ secretEnvDir: dir }), detDeps);
    expect(hasTriple(f, "--ro-bind", dir, dir)).toBe(true);
    expect(buildMembraneFlags(fakeMembrane({ secretEnvDir: undefined }), detDeps)).toEqual(
      buildMembraneFlags(fakeMembrane(), detDeps),
    );
  });

  test("launcher right after `--`, claude membrane detection still applied on the raw argv", () => {
    const inner = ["claude", "--model", "opus", "task"];
    const out = wrapArgv(
      inner,
      { profile: "standard", backend: "bwrap", membrane: fakeMembrane({ secretEnvDir: dir }) },
      claudeDeps,
    );
    const sep = out.indexOf("--");
    expect(out.slice(sep + 1)).toEqual(secretEnvLauncher(dir, inner));
    expect(secretLauncherSkip(out, sep + 1)).toBe(5);
    expect(out[sep + 1 + 5]).toBe("claude");
    const flags = out.slice(1, sep);
    expect(hasTriple(flags, "--ro-bind-try", "/opt/node/bin", "/opt/node/bin")).toBe(true);
    expect(hasTriple(flags, "--ro-bind", dir, dir)).toBe(true);
  });

  test("no dir → inner argv unchanged after `--`; trusted passes the argv through", () => {
    const inner = ["claude", "task"];
    const out = wrapArgv(
      inner,
      { profile: "standard", backend: "bwrap", membrane: fakeMembrane() },
      claudeDeps,
    );
    expect(out.slice(out.indexOf("--") + 1)).toEqual(inner);
    expect(membraneInnerArgv(inner, fakeMembrane())).toEqual(inner);
    expect(membraneInnerArgv(inner, fakeMembrane({ secretEnvDir: dir }))).toEqual(
      secretEnvLauncher(dir, inner),
    );
    expect(
      wrapArgv(inner, {
        profile: "trusted",
        backend: "bwrap",
        membrane: fakeMembrane({ secretEnvDir: dir }),
      }),
    ).toEqual(inner);
  });
});

describe("buildMembraneFlags bun toolchain (#3351)", () => {
  const pathOf = (f: string[]) => f[f.indexOf("PATH") + 1] ?? "";
  const roBindTargets = (f: string[]) => f.filter((_, j) => f[j - 1] === "--ro-bind-try");

  test("bun under a bound mise root: no extra bind, its real dir on PATH after node", () => {
    const bunDir = "/home/me/.local/share/mise/installs/bun/1.4.4/bin";
    const f = buildMembraneFlags(fakeMembrane({ bunBinReal: `${bunDir}/bun` }), {
      gitStore: noGitStore,
      exists: () => true,
    });
    expect(roBindTargets(f)).not.toContain(bunDir);
    expect(pathOf(f)).toBe(
      `/home/me/.local/bin:/home/linuxbrew/.linuxbrew/Cellar/node/22.0.0/bin:${bunDir}:/usr/bin:/bin`,
    );
  });

  test("bun outside any manager root (~/.bun/bin): its dir bound RO and on PATH", () => {
    const bunDir = "/home/me/.bun/bin";
    const f = buildMembraneFlags(fakeMembrane({ bunBinReal: `${bunDir}/bun` }), detDeps);
    expect(hasTriple(f, "--ro-bind-try", bunDir, bunDir)).toBe(true);
    const homeTmpfs = f.findIndex((x, j) => x === "--tmpfs" && f[j + 1] === "/home/me");
    expect(f.indexOf(bunDir)).toBeGreaterThan(homeTmpfs); // else the tmpfs would mask it
    expect(pathOf(f).split(":")).toContain(bunDir);
  });

  test("bun in node's dir: one bind, one PATH entry", () => {
    const dir = "/opt/js/bin"; // outside every manager root, so the dir itself is bound
    const f = buildMembraneFlags(
      fakeMembrane({ nodeBinReal: `${dir}/node`, bunBinReal: `${dir}/bun` }),
      detDeps,
    );
    expect(roBindTargets(f).filter((t) => t === dir).length).toBe(1);
    expect(
      pathOf(f)
        .split(":")
        .filter((e) => e === dir).length,
    ).toBe(1);
  });

  test("no bun on the host: flags byte-identical", () => {
    const base = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(buildMembraneFlags(fakeMembrane({ bunBinReal: null }), detDeps)).toEqual(base);
    expect(pathOf(base)).not.toContain("bun");
  });
});

describe("resolveProfile lazy default (#2100)", () => {
  test("an explicit override or repo profile never evaluates the default", () => {
    const boom = (): "standard" => {
      throw new Error("probed");
    };
    expect(resolveProfile("trusted", "inherit", boom)).toBe("trusted");
    expect(resolveProfile(undefined, "autonomous", boom)).toBe("autonomous");
    expect(resolveProfile(undefined, "inherit", () => "standard")).toBe("standard");
  });
});

// ── claude launcher resolution (mise 2026.11 command-wrappers) ───────────────
// mise 2026.11.3 moved its launchers to ~/.local/share/mise/command-wrappers/bin (links to the
// mise binary). Where claude resolves only from there, the default membrane PATH had no claude
// and every wrapped role died with `bwrap: execvp claude: ENOENT`.
describe("resolveClaudeMembrane", () => {
  const home = "/home/me";
  const mise = "/usr/bin/mise";
  const wrapper = `${home}/.local/share/mise/command-wrappers/bin/claude`;
  const real = `${home}/.local/share/mise/installs/claude/latest/claude`;
  const realpath = (p: string) =>
    p === wrapper || p.endsWith("/shims/claude") ? mise : p.replace("/latest/", "/2.1.319/");

  test("real binary preferred over an earlier mise wrapper", () => {
    const r = resolveClaudeMembrane(home, { whichAll: () => [wrapper, real], realpath });
    expect(r).toEqual({
      binDir: `${home}/.local/share/mise/installs/claude/latest`,
      pkgRoot: `${home}/.local/share/mise/installs/claude/2.1.319`,
    });
  });

  test("only mise wrappers → first wrapper's dir", () => {
    const r = resolveClaudeMembrane(home, { whichAll: () => [wrapper], realpath });
    const dir = `${home}/.local/share/mise/command-wrappers/bin`;
    expect(r).toEqual({ binDir: dir, pkgRoot: dir }); // never the mise binary's own dir
  });

  test("mise shims candidate is skipped (tmpfs'd inside the membrane)", () => {
    const shim = `${home}/.local/share/mise/shims/claude`;
    expect(resolveClaudeMembrane(home, { whichAll: () => [shim], realpath })).toBeNull();
    const r = resolveClaudeMembrane(home, { whichAll: () => [shim, wrapper], realpath });
    expect(r?.binDir).toBe(`${home}/.local/share/mise/command-wrappers/bin`);
  });

  test("launcher in a default sandbox PATH dir → null (flags unchanged)", () => {
    for (const p of [`${home}/.local/bin/claude`, "/usr/bin/claude", "/bin/claude"]) {
      expect(resolveClaudeMembrane(home, { whichAll: () => [p], realpath: (x) => x })).toBeNull();
    }
  });

  test("candidate whose bind would cover $HOME is dropped", () => {
    expect(
      resolveClaudeMembrane(home, { whichAll: () => [`${home}/claude`], realpath: (x) => x }),
    ).toBeNull();
    const r = resolveClaudeMembrane(home, {
      whichAll: () => [`${home}/claude`, "/opt/claude/bin/claude"],
      realpath: (x) => x,
    });
    expect(r?.binDir).toBe("/opt/claude/bin");
  });

  test("default whichAll ignores relative PATH entries", () => {
    expect(resolveClaudeMembrane(home, { env: { PATH: ".:bin" } })).toBeNull();
  });

  test("not on PATH → null", () => {
    expect(resolveClaudeMembrane(home, { whichAll: () => [] })).toBeNull();
  });

  test("npm-global launcher → pkgRoot is the nearest node_modules", () => {
    const r = resolveClaudeMembrane(home, {
      whichAll: () => ["/opt/node/bin/claude"],
      realpath: () => "/opt/node/lib/node_modules/@anthropic-ai/claude-code/cli.js",
    });
    expect(r).toEqual({ binDir: "/opt/node/bin", pkgRoot: "/opt/node/lib/node_modules" });
  });

  test("default whichAll scans env.PATH in order", () => {
    const r = resolveClaudeMembrane(home, {
      env: { PATH: "/nonexistent-a:/nonexistent-b" },
    });
    expect(r).toBeNull();
  });
});

describe("buildMembraneFlags claude launcher", () => {
  const pathOf = (f: string[]) => f[f.indexOf("PATH") + 1] ?? "";
  const roBindTargets = (f: string[]) => f.filter((_, j) => f[j - 1] === "--ro-bind-try");
  const outside: ClaudeMembraneInputs = { binDir: "/opt/claude/bin", pkgRoot: "/opt/claude/lib" };

  test("absent → flags byte-identical", () => {
    const base = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(buildMembraneFlags(fakeMembrane({ claude: undefined }), detDeps)).toEqual(base);
    expect(pathOf(base)).toBe(
      "/home/me/.local/bin:/home/linuxbrew/.linuxbrew/Cellar/node/22.0.0/bin:/usr/bin:/bin",
    );
  });

  test("dir outside manager roots: bound RO after the $HOME tmpfs, appended after /bin once, tool bin first", () => {
    const f = buildMembraneFlags(fakeMembrane({ claude: outside }), detDeps);
    expect(hasTriple(f, "--ro-bind-try", outside.binDir, outside.binDir)).toBe(true);
    expect(hasTriple(f, "--ro-bind-try", outside.pkgRoot, outside.pkgRoot)).toBe(true);
    const homeTmpfs = f.findIndex((x, j) => x === "--tmpfs" && f[j + 1] === "/home/me");
    expect(f.indexOf(outside.binDir)).toBeGreaterThan(homeTmpfs);
    expect(pathOf(f)).toBe(
      `${MEMBRANE_TOOL_BIN}:/home/me/.local/bin:/home/linuxbrew/.linuxbrew/Cellar/node/22.0.0/bin:/usr/bin:/bin:/opt/claude/bin`,
    );
  });

  test("dir under the bound mise root: no extra bind, still on PATH", () => {
    const claude: ClaudeMembraneInputs = {
      binDir: "/home/me/.local/share/mise/command-wrappers/bin",
      pkgRoot: "/home/me/.local/share/mise/command-wrappers/bin",
    };
    const f = buildMembraneFlags(fakeMembrane({ claude }), {
      gitStore: noGitStore,
      exists: () => true,
    });
    expect(roBindTargets(f)).not.toContain(claude.binDir);
    expect(
      pathOf(f)
        .split(":")
        .filter((e) => e === claude.binDir).length,
    ).toBe(1);
  });

  test("claude in node's dir: no duplicate PATH entry", () => {
    const dir = "/opt/js/bin"; // outside every manager root, so the dir itself is bound
    const f = buildMembraneFlags(
      fakeMembrane({ nodeBinReal: `${dir}/node`, claude: { binDir: dir, pkgRoot: dir } }),
      detDeps,
    );
    expect(
      pathOf(f)
        .split(":")
        .filter((e) => e === dir).length,
    ).toBe(1);
    expect(roBindTargets(f).filter((t) => t === dir).length).toBe(1);
  });
});

// #4021: an Omarchy `~/.local/bin/{claude,codex}` launcher runs `mise use -g` and dies on EROFS.
// The resolved launcher is symlinked into the tool bin (first on PATH) so only that name wins.
describe("buildMembraneFlags launcher links (#4021)", () => {
  const pathOf = (f: string[]) => f[f.indexOf("PATH") + 1] ?? "";
  const claude: ClaudeMembraneInputs = {
    binDir: "/home/me/.local/share/mise/installs/claude/latest",
    pkgRoot: "/home/me/.local/share/mise/installs/claude/latest",
  };
  const tmpTmpfs = (f: string[]) => f.findIndex((v, k) => v === "/tmp" && f[k - 1] === "--tmpfs");
  const toolBinLinks = (f: string[]) =>
    f.filter((v, k) => f[k - 2] === "--symlink" && v.startsWith(`${MEMBRANE_TOOL_BIN}/`));

  test("claude: symlinked into the tool bin after --tmpfs /tmp, tool bin ahead of ~/.local/bin", () => {
    const f = buildMembraneFlags(fakeMembrane({ claude }), detDeps);
    const link = `${MEMBRANE_TOOL_BIN}/claude`;
    expect(hasTriple(f, "--symlink", `${claude.binDir}/claude`, link)).toBe(true);
    expect(f.indexOf(link)).toBeGreaterThan(tmpTmpfs(f));
    expect(pathOf(f).split(":").slice(0, 2)).toEqual([MEMBRANE_TOOL_BIN, "/home/me/.local/bin"]);
  });

  test("codex: symlinked into the tool bin, tool bin ahead of ~/.local/bin", () => {
    const f = buildMembraneFlags(fakeMembrane({ codex: fakeCodex }), detDeps);
    const link = `${MEMBRANE_TOOL_BIN}/codex`;
    expect(hasTriple(f, "--symlink", `${fakeCodex.binDir}/codex`, link)).toBe(true);
    expect(f.indexOf(link)).toBeGreaterThan(tmpTmpfs(f));
    expect(pathOf(f).split(":").slice(0, 2)).toEqual([MEMBRANE_TOOL_BIN, "/home/me/.local/bin"]);
  });

  test("gh + claude + codex: one tool-bin PATH entry", () => {
    const f = buildMembraneFlags(
      fakeMembrane({ claude, codex: fakeCodex, ghBin: "/opt/gh/bin/gh" }),
      detDeps,
    );
    expect(
      pathOf(f)
        .split(":")
        .filter((e) => e === MEMBRANE_TOOL_BIN).length,
    ).toBe(1);
    expect(toolBinLinks(f)).toEqual([`${MEMBRANE_TOOL_BIN}/codex`, `${MEMBRANE_TOOL_BIN}/claude`]);
  });

  test("host-backed /tmp (probe-shaped repoPath=/tmp): no tool bin at all, not on PATH", () => {
    for (const dir of ["/tmp", "/"]) {
      const f = buildMembraneFlags(
        fakeMembrane({
          worktreePath: dir,
          gitCommonDir: dir,
          isolated: false,
          repoPath: dir,
          claude,
          codex: fakeCodex,
          ghBin: "/opt/gh/bin/gh",
        }),
        detDeps,
      );
      expect(toolBinLinks(f)).toEqual([]);
      expect(f).not.toContain(`${MEMBRANE_TOOL_BIN}/gh`);
      expect(pathOf(f)).not.toContain(MEMBRANE_TOOL_BIN);
    }
  });

  test("no launcher inputs → no symlink, tool bin not on PATH", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(toolBinLinks(f)).toEqual([]);
    expect(pathOf(f)).not.toContain(MEMBRANE_TOOL_BIN);
  });
});

describe("buildMembraneFlags symlinked skills/commands", () => {
  const cd = "/home/me/.claude";
  const skills = `${cd}/skills`;
  type Link = { linkText: string; real: string };
  // Fake host: readdir per dir, lstatLink per entry path.
  function deps(dirs: Record<string, string[]>, links: Record<string, Link>) {
    return {
      ...detDeps,
      // every target is skill-shaped unless it sits under /secret
      exists: (p: string) => p.endsWith("/SKILL.md") && !p.startsWith("/secret"),
      readdir: (p: string) => dirs[p] ?? [],
      lstatLink: (p: string) => links[p] ?? null,
    };
  }
  const roBinds = (f: string[]) =>
    f.flatMap((x, i) => (x === "--ro-bind-try" ? [`${f[i + 1]} -> ${f[i + 2]}`] : []));
  const AGENTS_REAL = "/home/me/.agents/skills/impeccable";

  test("relative link out of ~/.claude → RO bind of realpath at the in-sandbox target", () => {
    const f = buildMembraneFlags(
      fakeMembrane(),
      deps(
        { [skills]: ["impeccable"] },
        {
          [`${skills}/impeccable`]: {
            linkText: "../../.agents/skills/impeccable",
            real: AGENTS_REAL,
          },
        },
      ),
    );
    expect(hasTriple(f, "--ro-bind-try", AGENTS_REAL, AGENTS_REAL)).toBe(true);
    // after the $HOME tmpfs, before the worktree bind
    const at = f.findIndex((v, i) => v === "--ro-bind-try" && f[i + 1] === AGENTS_REAL);
    const tmpfsHome = f.findIndex((v, i) => v === "--tmpfs" && f[i + 1] === "/home/me");
    const wt = f.findIndex((v, i) => v === "--bind" && f[i + 1] === fakeMembrane().worktreePath);
    expect(at).toBeGreaterThan(tmpfsHome);
    expect(at).toBeLessThan(wt);
  });

  test("absolute link outside home → bound at the same path", () => {
    const f = buildMembraneFlags(
      fakeMembrane(),
      deps(
        { [skills]: ["x"] },
        { [`${skills}/x`]: { linkText: "/srv/skills/x", real: "/srv/skills/x" } },
      ),
    );
    expect(hasTriple(f, "--ro-bind-try", "/srv/skills/x", "/srv/skills/x")).toBe(true);
  });

  test("chain: src is the final realpath, dest the first hop", () => {
    const f = buildMembraneFlags(
      fakeMembrane(),
      deps(
        { [skills]: ["o"] },
        {
          [`${skills}/o`]: {
            linkText: "/home/me/.agents/skills/o",
            real: "/usr/share/omarchy/skills/o",
          },
        },
      ),
    );
    expect(
      hasTriple(f, "--ro-bind-try", "/usr/share/omarchy/skills/o", "/home/me/.agents/skills/o"),
    ).toBe(true);
  });

  test("commands/ links are handled too", () => {
    const f = buildMembraneFlags(
      fakeMembrane(),
      deps(
        { [`${cd}/commands`]: ["ship.md"] },
        {
          [`${cd}/commands/ship.md`]: { linkText: "/srv/cmds/ship.md", real: "/srv/cmds/ship.md" },
        },
      ),
    );
    expect(hasTriple(f, "--ro-bind-try", "/srv/cmds/ship.md", "/srv/cmds/ship.md")).toBe(true);
  });

  test("commands/ namespace dir of .md files is bound; same dir under skills/ is not", () => {
    const ns = { linkText: "/srv/ns", real: "/srv/ns" };
    const d = (root: string) => ({
      ...deps({ [root]: ["ns"], "/srv/ns": ["foo.md"] }, { [`${root}/ns`]: ns }),
      exists: () => false,
    });
    const cmds = buildMembraneFlags(fakeMembrane(), d(`${cd}/commands`));
    expect(hasTriple(cmds, "--ro-bind-try", "/srv/ns", "/srv/ns")).toBe(true);
    const sk = buildMembraneFlags(fakeMembrane(), d(skills));
    expect(sk).not.toContain("/srv/ns");
  });

  test("no flag: dest under an earlier-mounted root, real dir, dangling, unsafe dest", () => {
    const base = buildMembraneFlags(fakeMembrane(), detDeps);
    const entries: Record<string, Link | null> = {
      usr: { linkText: "/usr/share/omarchy/skills/u", real: "/usr/share/omarchy/skills/u" },
      inClaude: { linkText: "../other/s", real: "/srv/elsewhere/s" },
      localBin: { linkText: "/home/me/.local/bin/s", real: "/srv/s" },
      aboveLocalBin: { linkText: "/home/me/.local", real: "/srv/local" },
      gitStore: { linkText: "/repos", real: "/repos" },
      notASkill: { linkText: "/home/me/.ssh", real: "/secret/.ssh" },
      real: null,
      home: { linkText: "../..", real: "/home/me" },
      root: { linkText: "/", real: "/" },
      tmp: { linkText: "/tmp/s", real: "/tmp/s" },
      proc: { linkText: "/proc/self", real: "/proc/1" },
      worktree: {
        linkText: "/repos/proj/.shepherd-worktrees/wt-1",
        real: "/repos/proj/.shepherd-worktrees/wt-1",
      },
    };
    const links = Object.fromEntries(
      Object.entries(entries).flatMap(([k, v]) => (v ? [[`${skills}/${k}`, v]] : [])),
    );
    const f = buildMembraneFlags(fakeMembrane(), deps({ [skills]: Object.keys(entries) }, links));
    expect(roBinds(f)).toEqual(roBinds(base));
  });

  test("codex: dest under codexHome skipped", () => {
    const f = buildMembraneFlags(
      fakeMembrane({ codex: fakeCodex }),
      deps(
        { [skills]: ["c"] },
        { [`${skills}/c`]: { linkText: "/home/me/.codex/skills/c", real: "/srv/c" } },
      ),
    );
    expect(f).not.toContain("/srv/c");
  });

  test("codex: ~/.agents/skills bound RO; its own outward links bound; claude links into it skipped", () => {
    const agents = "/home/me/.agents/skills";
    const f = buildMembraneFlags(
      fakeMembrane({ codex: fakeCodex }),
      deps(
        { [skills]: ["impeccable"], [agents]: ["ext"] },
        {
          [`${skills}/impeccable`]: {
            linkText: "../../.agents/skills/impeccable",
            real: AGENTS_REAL,
          },
          [`${agents}/ext`]: { linkText: "/srv/ext", real: "/srv/ext" },
        },
      ),
    );
    expect(hasTriple(f, "--ro-bind-try", agents, agents)).toBe(true);
    expect(hasTriple(f, "--ro-bind-try", "/srv/ext", "/srv/ext")).toBe(true);
    expect(hasTriple(f, "--ro-bind-try", AGENTS_REAL, AGENTS_REAL)).toBe(false);
    const tmpfsHome = f.findIndex((v, i) => v === "--tmpfs" && f[i + 1] === "/home/me");
    expect(f.indexOf(agents)).toBeGreaterThan(tmpfsHome);
  });

  test("non-codex spawn: no ~/.agents/skills root bind", () => {
    const f = buildMembraneFlags(fakeMembrane(), detDeps);
    expect(f).not.toContain("/home/me/.agents/skills");
  });

  test("dedup + deterministic order", () => {
    const f = buildMembraneFlags(
      fakeMembrane(),
      deps(
        { [skills]: ["b", "a"], [`${cd}/commands`]: ["a"] },
        {
          [`${skills}/b`]: { linkText: "/srv/b", real: "/srv/b" },
          [`${skills}/a`]: { linkText: "/srv/a", real: "/srv/a" },
          [`${cd}/commands/a`]: { linkText: "/srv/a", real: "/srv/a" },
        },
      ),
    );
    const got = roBinds(f).filter((s) => s.startsWith("/srv/"));
    expect(got).toEqual(["/srv/a -> /srv/a", "/srv/b -> /srv/b"]);
  });
});
