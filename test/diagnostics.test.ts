import { maintenance } from "../src/maintenance";
import { HerdrUpdateService } from "../src/herdr-update";
import { describe, expect, it, spyOn } from "bun:test";
import {
  DiagnosticsService,
  classifyHerdrFleet,
  classifyHostCapacity,
  classifyPreviewProbes,
  classifySandboxEgress,
  classifyPostgres,
  classifyEntireSecret,
  classifyTmpInodes,
  defaultReadHerdrFleet,
  resolveChromiumBinary,
  defaultRunRemediation,
  hasMeaningfulLimit,
  herdrLimitFromProps,
  agentSliceLimitFromProps,
  nextDiagnosticsDelay,
  parseMemTotal,
  parseSwap,
  proposeHostLimits,
  applyAcceptance,
  parseAcceptedChecks,
  pruneAccepted,
  DiagnosticsAcceptError,
  type AcceptedChecks,
  type DiagnosticsDeps,
  type HostCapacityFacts,
  type SandboxEgressFacts,
} from "../src/diagnostics";
import {
  parseCgroupUnit,
  parseMemAvailable,
  parsePsiAvg10,
  parseSystemctlShow,
} from "../src/host-parse";
import type { EntireExpiry } from "../src/entire-connection";
import type { HerdrAgent } from "../src/herdr";
import type { MiseClaudeState } from "../src/mise-claude";
import {
  DIAGNOSTICS_TTL_MS,
  DIAGNOSTICS_INTERVAL_MS,
  DIAGNOSTICS_RECHECK_INTERVAL_MS,
  GH_PROBE_ATTEMPTS,
  config,
} from "../src/config";
import type { DiagnosticState } from "../src/types";
import { REMEDIATIONS } from "../src/remediations";
import type { DiagnosticCheck } from "../src/types";
import { SessionStore } from "../src/store";
import { listRepos } from "../src/repos";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import {
  readTmpPressureSignal,
  sweepClaudeTmp,
  tmpEntryBands,
  tmpInodeBands,
} from "../src/tmp-sweep";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ── injected-runner helpers ────────────────────────────────────────────────────
// A runner that returns canned `--version` output per binary; throw to simulate a
// missing binary. The defaults model a fully-healthy machine well above the floors.
function versionRunner(map: Record<string, string | Error>): DiagnosticsDeps["runVersion"] {
  return async (bin) => {
    const v = map[bin];
    if (v === undefined) throw new Error(`unexpected bin ${bin}`);
    if (v instanceof Error) throw v;
    return v;
  };
}

const HEALTHY_VERSIONS: Record<string, string> = {
  herdr: "herdr 0.7.0",
  bun: "1.3.10",
  node: "v24.14.1",
  git: "git version 2.45.0",
  claude: "1.2.3 (Claude Code)",
  codex: "@openai/codex 0.122.0",
};

// A fully-healthy deps bag; spread + override per test.
function healthyDeps(): DiagnosticsDeps {
  return {
    runVersion: versionRunner({ ...HEALTHY_VERSIONS }),
    // herdr daemon reachable (agent list exits 0). Override with a rejecting fn to
    // model an offline server. Without this default, the real `execFileAsync` probe
    // would shell out to an absent daemon and redden every herdr/overall-ok assertion.
    runHerdrLiveness: async () => {},
    runGhAuth: async () => {},
    // gh probe now retries transient failures; zero delay keeps the failure-path tests
    // (which reject synchronously) from accruing real wall-time.
    ghProbeRetryDelayMs: 0,
    resolveHost: async () => "node.example.ts.net",
    // served-status JSON (tailscale serve status --json) that maps config.port (default 7330) → port 443.
    runServeStatus: async () =>
      JSON.stringify({
        Web: {
          "node.example.ts.net:443": {
            Handlers: { "/": { Proxy: "http://127.0.0.1:7330" } },
          },
        },
      }),
    // sandbox_membrane (#2111): a host whose bwrap membrane launches both agent binaries → ok. The
    // dep has NO functional default (the real read spawns bwrap), so it MUST be wired here or the
    // row degrades to `optional`/uninspectable.
    readMembraneLaunch: async () => ({
      backend: "bwrap" as const,
      agents: [
        { agent: "claude" as const, state: "ok" as const },
        { agent: "codex" as const, state: "ok" as const },
      ],
    }),
    // sandbox_egress (#3459): egress self-test passes → ok. No functional default (the real read
    // spawns the firewall stack), so it MUST be wired here or the row degrades to optional.
    readSandboxEgress: async () => ({
      sandboxBackend: "bwrap" as const,
      egress: { backend: "slirp4netns" as const, missingTools: [] },
      autonomousRepos: [],
    }),
    // Pin the Codex auth mode so the codex_model_auth advisory is deterministically absent here
    // (it must not depend on the test host's real ~/.codex/auth.json).
    readCodexAuthMode: () => "unknown",
    // claude_trust (#1683) surfaces only under subscription auth with Claude present. Pin both so
    // the ambient snapshot is deterministic and all-ok (trusted → ok); override per case below.
    isApiKeyAuth: () => false,
    readClaudeTrusted: async () => true,
    // host_capacity (#1732): a systemd-managed host WITH limits and no pressure → ok. Override
    // per case to model unbounded / pressure / uninspectable.
    readHostResources: async () => ({
      unit: "shepherd.service",
      userScope: true,
      limited: true,
      herdrLimited: true,
      swap: { total: 8_000_000_000, used: 100_000_000 },
      pressure: { memory: 0, io: 0 },
      memTotal: 32 * 1024 ** 3,
      cpuCount: 8,
    }),
    // herdr_health (#1835): a clean fleet (no live orphans) → ok. Injected because the service has
    // NO functional default (defaultReadHerdrFleet needs the store + herdr driver); without this
    // the probe's fail-safe reject would report herdr_health as optional/uninspectable and break
    // the all-ok assertions. Override per case to model leftover / husk / uninspectable.
    readHerdrFleet: async () => ({ orphanLive: 0, orphanHusk: 0 }),
    readComposeOrphans: async () => 0,
    // tmp_inodes (#1862): a roomy temp filesystem → ok. Injected because the default statfs's the
    // REAL tmpdir(), whose inode use varies by host — without pinning it, every all-ok/overall
    // assertion here would flip on a machine whose /tmp happens to be under pressure.
    readTmpInodes: async () => ({
      signal: { kind: "inode-pct" as const, usePct: 12 },
      warnPct: 80,
      errorPct: 95,
      warnEntries: 1000,
      errorEntries: 10000,
    }),
    // preview_probes (#1912): backend healthy + cell fresh → ok. Pinned so the row is
    // deterministic regardless of the test host's real /proc/lsof state.
    runPreviewProbe: async () => "ok",
    probeHealth: () => ({ state: "fresh", driven: true }),
    // chromium (Shared Browser): a resolvable binary → ok. Pinned so the row never depends on
    // which browsers the test host happens to have.
    resolveChromium: async () => "/usr/bin/chromium",
  };
}

/** A `claude_install` host shape; the defaults model "mise owns it, nothing left over". */
function miseState(over: Partial<MiseClaudeState>): MiseClaudeState {
  return {
    managed: true,
    pathVersion: "2.1.237",
    miseVersion: "2.1.237",
    nativeOnPath: false,
    nativeResidue: null,
    ...over,
  };
}

function byId(checks: DiagnosticCheck[], id: string): DiagnosticCheck {
  const c = checks.find((x) => x.id === id);
  if (!c) throw new Error(`no check ${id}`);
  return c;
}

// Probe-payload purity: a check carries id/state/hintKey + (optionally) the
// non-secret `remediation` command — and NOTHING else (no stdout/tokens/paths).
function assertPure(check: DiagnosticCheck) {
  const allowed = new Set([
    "hintKey",
    "id",
    "remediation",
    "state",
    "fixActionKey",
    "fixActionParams",
    "hintParams",
    "accepted",
  ]);
  for (const k of Object.keys(check)) expect(allowed.has(k)).toBe(true);
  expect(typeof check.id).toBe("string");
  expect(typeof check.state).toBe("string");
  expect(typeof check.hintKey).toBe("string");
  if ("remediation" in check) expect(typeof check.remediation).toBe("string");
  if ("fixActionKey" in check) expect(typeof check.fixActionKey).toBe("string");
  // fixActionParams pins the claimed purity boundary: non-secret host facts only — unit names +
  // limit strings, never a path (`/`), token, or identity shape.
  if (check.fixActionParams) {
    for (const v of Object.values(check.fixActionParams)) expect(typeof v).toBe("string");
    if ("units" in check.fixActionParams) {
      expect(check.fixActionParams.units).toMatch(/^[\w.-]+( [\w.-]+)*$/);
    }
    if ("memoryHigh" in check.fixActionParams) {
      expect(check.fixActionParams.memoryHigh).toMatch(/^\d+G$/);
    }
    if ("cpuQuota" in check.fixActionParams) {
      expect(check.fixActionParams.cpuQuota).toMatch(/^\d+%$/);
    }
  }
  // hintParams pins the same boundary for the row's OWN message (claude_install #2052): version
  // triples, a scaled size, a count — never a path (`/`), token, or identity shape.
  if (check.hintParams) {
    for (const v of Object.values(check.hintParams)) {
      expect(typeof v).toBe("string");
      expect(v).not.toContain("/");
    }
    for (const k of ["running", "managed"] as const) {
      if (k in check.hintParams) expect(check.hintParams[k]).toMatch(/^\d+\.\d+\.\d+$/);
    }
    if ("size" in check.hintParams) {
      expect(check.hintParams.size).toMatch(/^\d+(\.\d+)? [KMG]B$/);
    }
    if ("count" in check.hintParams) expect(check.hintParams.count).toMatch(/^\d+$/);
  }
}

describe("DiagnosticsService probes", () => {
  it("reports all-ok on a healthy machine", async () => {
    const svc = new DiagnosticsService(healthyDeps());
    const snap = await svc.check(1000);
    expect(snap.overall).toBe("ok");
    expect(snap.generatedAt).toBe(1000);
    expect(snap.checks).toHaveLength(17);
    expect(snap.checks.map((c) => c.id).sort()).toEqual([
      "bun",
      "chromium",
      "claude",
      "claude_trust",
      "codex",
      "docker_compose",
      "gh",
      "git",
      "herdr",
      "herdr_health",
      "host_capacity",
      "node",
      "preview_probes",
      "sandbox_egress",
      "sandbox_membrane",
      "tailscale",
      "tmp_inodes",
    ]);
    for (const c of snap.checks) {
      assertPure(c);
      expect(c.state).toBe("ok");
    }
  });

  // ── version probes: ok / outdated(warning) / missing(error) ──────────────────
  for (const [id, bin, okOut, oldOut, okKey, outKey, missKey] of [
    [
      "herdr",
      "herdr",
      "herdr 0.7.0",
      "herdr 0.5.0",
      "diagnostics_hint_herdr_ok",
      "diagnostics_hint_herdr_outdated",
      "diagnostics_hint_herdr_missing",
    ],
    [
      "bun",
      "bun",
      "1.3.10",
      "1.0.0",
      "diagnostics_hint_bun_ok",
      "diagnostics_hint_bun_outdated",
      "diagnostics_hint_bun_missing",
    ],
    [
      "node",
      "node",
      "v24.14.1",
      "v18.0.0",
      "diagnostics_hint_node_ok",
      "diagnostics_hint_node_outdated",
      "diagnostics_hint_node_missing",
    ],
  ] as const) {
    it(`${id}: ok when current`, async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runVersion: versionRunner({ ...HEALTHY_VERSIONS, [bin]: okOut }),
      });
      const c = byId((await svc.check(0)).checks, id);
      expect(c.state).toBe("ok");
      expect(c.hintKey).toBe(okKey);
    });
    it(`${id}: warning when below floor`, async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runVersion: versionRunner({ ...HEALTHY_VERSIONS, [bin]: oldOut }),
      });
      const c = byId((await svc.check(0)).checks, id);
      expect(c.state).toBe("warning");
      expect(c.hintKey).toBe(outKey);
    });
    it(`${id}: error when missing`, async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runVersion: versionRunner({ ...HEALTHY_VERSIONS, [bin]: new Error("ENOENT") }),
      });
      const c = byId((await svc.check(0)).checks, id);
      expect(c.state).toBe("error");
      expect(c.hintKey).toBe(missKey);
    });
  }

  // ── herdr: server liveness (issue #1559) ─────────────────────────────────────
  // A parseable `--version` proves only that the BINARY is present; the daemon must
  // also answer. A reachable binary with a dead server is `error` (offline), not `ok`.
  describe("herdr server liveness", () => {
    it("distinguishes a protocol mismatch from offline and offers no shell remediation", async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runHerdrLiveness: async () => {
          throw Object.assign(new Error("runtime unavailable"), {
            runtimeState: "restart_required",
          });
        },
      });
      const check = byId((await svc.check(0)).checks, "herdr");
      expect(check.hintKey).toBe("diagnostics_hint_herdr_restart");
      expect(check.remediation).toBeUndefined();
    });

    it("does not call an unverified runtime offline", async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runHerdrLiveness: async () => {
          throw Object.assign(new Error("runtime unavailable"), { runtimeState: "unknown" });
        },
      });
      expect(byId((await svc.check(0)).checks, "herdr").hintKey).toBe(
        "diagnostics_hint_herdr_unknown",
      );
    });

    const offline = () => Promise.reject(new Error("connect ECONNREFUSED"));

    it("error/offline when the binary is present but the daemon is unreachable", async () => {
      const svc = new DiagnosticsService({ ...healthyDeps(), runHerdrLiveness: offline });
      const c = byId((await svc.check(0)).checks, "herdr");
      expect(c.state).toBe("error");
      expect(c.hintKey).toBe("diagnostics_hint_herdr_offline");
      assertPure(c);
    });

    it("ok when the binary is current AND the daemon answers", async () => {
      const svc = new DiagnosticsService({ ...healthyDeps(), runHerdrLiveness: async () => {} });
      const c = byId((await svc.check(0)).checks, "herdr");
      expect(c.state).toBe("ok");
      expect(c.hintKey).toBe("diagnostics_hint_herdr_ok");
    });

    it("error/unsupported on a herdr past the ceiling (0.9.6) — outranks liveness", async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runVersion: versionRunner({ ...HEALTHY_VERSIONS, herdr: "herdr 0.9.6" }),
        runHerdrLiveness: async () => {}, // even a healthy daemon can't rescue an unsupported version
      });
      const c = byId((await svc.check(0)).checks, "herdr");
      expect(c.state).toBe("error");
      expect(c.hintKey).toBe("diagnostics_hint_herdr_unsupported");
    });

    it("ok on herdr 0.7.5 (now supported) when the daemon answers", async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runVersion: versionRunner({ ...HEALTHY_VERSIONS, herdr: "herdr 0.7.5" }),
        runHerdrLiveness: async () => {},
      });
      const c = byId((await svc.check(0)).checks, "herdr");
      expect(c.state).toBe("ok");
      expect(c.hintKey).toBe("diagnostics_hint_herdr_ok");
    });

    it("offline outranks an outdated-version warning", async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runVersion: versionRunner({ ...HEALTHY_VERSIONS, herdr: "herdr 0.5.0" }),
        runHerdrLiveness: offline,
      });
      const c = byId((await svc.check(0)).checks, "herdr");
      expect(c.state).toBe("error");
      expect(c.hintKey).toBe("diagnostics_hint_herdr_offline");
    });

    it("skips the liveness probe when the binary is missing (stays _missing)", async () => {
      let pinged = false;
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runVersion: versionRunner({ ...HEALTHY_VERSIONS, herdr: new Error("ENOENT") }),
        runHerdrLiveness: async () => {
          pinged = true;
        },
      });
      const c = byId((await svc.check(0)).checks, "herdr");
      expect(c.state).toBe("error");
      expect(c.hintKey).toBe("diagnostics_hint_herdr_missing");
      expect(pinged).toBe(false);
    });

    it("an offline daemon drives the overall snapshot to error", async () => {
      const svc = new DiagnosticsService({ ...healthyDeps(), runHerdrLiveness: offline });
      const snap = await svc.check(0);
      expect(byId(snap.checks, "herdr").state).toBe("error");
      expect(snap.overall).toBe("error");
    });
  });

  // ── git: presence-only ───────────────────────────────────────────────────────
  it("git: ok when present", async () => {
    const svc = new DiagnosticsService(healthyDeps());
    const c = byId((await svc.check(0)).checks, "git");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_git_ok");
  });
  it("git: error when missing", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, git: new Error("ENOENT") }),
    });
    const c = byId((await svc.check(0)).checks, "git");
    expect(c.state).toBe("error");
    expect(c.hintKey).toBe("diagnostics_hint_git_missing");
  });

  // ── agent CLIs: Claude Code OR Codex is required; the other is optional ──────
  it("claude: ok when present", async () => {
    const svc = new DiagnosticsService(healthyDeps());
    const c = byId((await svc.check(0)).checks, "claude");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_claude_ok");
  });
  it("codex: ok when present", async () => {
    const svc = new DiagnosticsService(healthyDeps());
    const c = byId((await svc.check(0)).checks, "codex");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_codex_ok");
  });
  it("claude: optional when missing but Codex is present", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, claude: new Error("ENOENT") }),
    });
    const c = byId((await svc.check(0)).checks, "claude");
    expect(c.state).toBe("optional");
    expect(c.hintKey).toBe("diagnostics_hint_claude_optional");
  });
  it("codex: optional when missing but Claude Code is present", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, codex: new Error("ENOENT") }),
    });
    const c = byId((await svc.check(0)).checks, "codex");
    expect(c.state).toBe("optional");
    expect(c.hintKey).toBe("diagnostics_hint_codex_optional");
  });
  it("agent CLIs: both error when neither Claude Code nor Codex is present", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({
        ...HEALTHY_VERSIONS,
        claude: new Error("ENOENT"),
        codex: new Error("ENOENT"),
      }),
    });
    const snap = await svc.check(0);
    const claude = byId(snap.checks, "claude");
    const codex = byId(snap.checks, "codex");
    expect(claude.state).toBe("error");
    expect(claude.hintKey).toBe("diagnostics_hint_claude_missing");
    expect(codex.state).toBe("error");
    expect(codex.hintKey).toBe("diagnostics_hint_codex_missing");
    expect(snap.overall).toBe("error");
  });
  it("agent CLIs: optional missing peer keeps overall ok", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, codex: new Error("ENOENT") }),
    });
    const snap = await svc.check(0);
    expect(byId(snap.checks, "codex").state).toBe("optional");
    expect(snap.overall).toBe("ok");
  });

  // ── claude_trust (#1683): subscription-only, claude-gated folder-trust surfacing ──
  it("claude_trust: ok when Claude Code trusts the repo root", async () => {
    const svc = new DiagnosticsService({ ...healthyDeps(), readClaudeTrusted: async () => true });
    const c = byId((await svc.check(0)).checks, "claude_trust");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_claude_trust_ok");
    expect(c.fixActionKey).toBeUndefined();
  });
  it("claude_trust: warning + path-free fixActionKey when untrusted", async () => {
    const svc = new DiagnosticsService({ ...healthyDeps(), readClaudeTrusted: async () => false });
    const snap = await svc.check(0);
    const c = byId(snap.checks, "claude_trust");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_claude_trust_untrusted");
    expect(c.fixActionKey).toBe("diagnostics_fix_action_claude_trust");
    expect(c.remediation).toBeUndefined(); // code fix, not a shell command
    expect(snap.overall).toBe("warning");
  });
  it("claude_trust: absent under api-key auth (probe never wedges anything)", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      isApiKeyAuth: () => true,
      readClaudeTrusted: async () => false, // would be a warning if it surfaced
    });
    const checks = (await svc.check(0)).checks;
    expect(checks.find((c) => c.id === "claude_trust")).toBeUndefined();
  });
  it("claude_trust: absent when Claude Code is not installed", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, claude: new Error("ENOENT") }),
      readClaudeTrusted: async () => false,
    });
    const checks = (await svc.check(0)).checks;
    expect(checks.find((c) => c.id === "claude_trust")).toBeUndefined();
  });

  // ── claude_install (#2052): mise-managed claude vs the native copy ───────────
  it("claude_install: absent when the probe is unwired — a non-mise host is unchanged", async () => {
    const snap = await new DiagnosticsService(healthyDeps()).check(0);
    expect(snap.checks.find((c) => c.id === "claude_install")).toBeUndefined();
  });

  it("claude_install: absent when mise does not manage claude", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readMiseClaude: async () => miseState({ managed: false }),
    });
    const checks = (await svc.check(0)).checks;
    expect(checks.find((c) => c.id === "claude_install")).toBeUndefined();
  });

  it("claude_install: absent when Claude Code is not installed at all", async () => {
    let probed = false;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, claude: new Error("ENOENT") }),
      readMiseClaude: async () => {
        probed = true;
        return miseState({});
      },
    });
    const checks = (await svc.check(0)).checks;
    expect(checks.find((c) => c.id === "claude_install")).toBeUndefined();
    expect(probed).toBe(false);
  });

  it("claude_install: absent when the probe rejects — it never costs the claude/codex rows", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readMiseClaude: async () => {
        throw new Error("mise exploded");
      },
    });
    const snap = await svc.check(0);
    expect(snap.checks.find((c) => c.id === "claude_install")).toBeUndefined();
    expect(byId(snap.checks, "claude").state).toBe("ok");
    expect(byId(snap.checks, "codex").state).toBe("ok");
    expect(snap.overall).toBe("ok");
  });

  it("claude_install: ok when mise owns the running claude and nothing is left over", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readMiseClaude: async () => miseState({}),
    });
    const snap = await svc.check(0);
    const c = byId(snap.checks, "claude_install");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_claude_install_ok");
    expect(c.hintParams).toBeUndefined();
    assertPure(c);
    expect(snap.overall).toBe("ok");
  });

  it("claude_install: warning naming BOTH versions when the installs diverged", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readMiseClaude: async () =>
        miseState({ pathVersion: "2.1.226", miseVersion: "2.1.222", nativeOnPath: true }),
    });
    const snap = await svc.check(0);
    const c = byId(snap.checks, "claude_install");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_claude_install_diverged");
    expect(c.hintParams).toEqual({ running: "2.1.226", managed: "2.1.222" });
    assertPure(c);
    expect(snap.overall).toBe("warning");
  });

  it("claude_install: warning naming the leftover native tree's size and build count", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readMiseClaude: async () =>
        miseState({ nativeResidue: { count: 3, bytes: 938 * 1024 ** 2 } }),
    });
    const c = byId((await svc.check(0)).checks, "claude_install");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_claude_install_native_residue");
    expect(c.hintParams).toEqual({ size: "938 MB", count: "3" });
    assertPure(c);
  });

  it("claude_install: warning when a native copy merely MATCHES mise's version today", async () => {
    // No divergence yet, but what runs is the native copy mise cannot advance — and the spawn pin
    // is off there, so an `ok` row would claim a pin that was never applied.
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readMiseClaude: async () => miseState({ nativeOnPath: true }),
    });
    const c = byId((await svc.check(0)).checks, "claude_install");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_claude_install_native_on_path");
    expect(c.hintParams).toEqual({ running: "2.1.237" });
    assertPure(c);
  });

  it("claude_install: divergence outranks residue — the native tree is then the live install", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readMiseClaude: async () =>
        miseState({
          pathVersion: "2.1.226",
          miseVersion: "2.1.222",
          nativeOnPath: true,
          nativeResidue: { count: 3, bytes: 938 * 1024 ** 2 },
        }),
    });
    const c = byId((await svc.check(0)).checks, "claude_install");
    expect(c.hintKey).toBe("diagnostics_hint_claude_install_diverged");
  });

  it("claude_install: guidance-only — never carries a one-click fix", async () => {
    for (const state of [
      miseState({ pathVersion: "2.1.226", miseVersion: "2.1.222" }),
      miseState({ nativeOnPath: true }),
      miseState({ nativeResidue: { count: 1, bytes: 1024 ** 2 } }),
    ]) {
      const svc = new DiagnosticsService({ ...healthyDeps(), readMiseClaude: async () => state });
      const c = byId((await svc.check(0)).checks, "claude_install");
      expect(c.remediation).toBeUndefined();
      expect(c.fixActionKey).toBeUndefined();
    }
  });

  // ── gh: exit-code only, never stdout ─────────────────────────────────────────
  it("gh: ok when auth status exits zero", async () => {
    const svc = new DiagnosticsService(healthyDeps());
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_gh_ok");
  });
  it("gh: error + gh_missing when binary is absent (ENOENT)", async () => {
    const enoent = Object.assign(new Error("gh not found"), { code: "ENOENT" });
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runGhAuth: async () => {
        throw enoent;
      },
    });
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("error");
    expect(c.hintKey).toBe("diagnostics_hint_gh_missing");
    assertPure(c);
  });
  it("gh: error + gh_not_authenticated when auth fails (non-zero exit)", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runGhAuth: async () => {
        // simulate a non-zero exit carrying account identity in the message — it
        // must NOT leak into the payload.
        throw new Error("You are not logged into any GitHub hosts. account: secret-user");
      },
    });
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("error");
    expect(c.hintKey).toBe("diagnostics_hint_gh_not_authenticated");
    // payload purity: no stdout / token / identity bleed.
    assertPure(c);
    expect(JSON.stringify(c)).not.toContain("secret-user");
  });

  // ── tailscale: logged-in + serving ───────────────────────────────────────────
  it("tailscale: ok when logged in and serving config.port", async () => {
    const svc = new DiagnosticsService(healthyDeps());
    const c = byId((await svc.check(0)).checks, "tailscale");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_tailscale_ok");
  });
  it("tailscale: error when not logged in (no host)", async () => {
    const svc = new DiagnosticsService({ ...healthyDeps(), resolveHost: async () => null });
    const c = byId((await svc.check(0)).checks, "tailscale");
    expect(c.state).toBe("error");
    expect(c.hintKey).toBe("diagnostics_hint_tailscale_missing");
  });
  it("tailscale: warning when logged in but not serving the port", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      // Valid JSON but no Proxy entry targeting port 7330
      runServeStatus: async () =>
        JSON.stringify({
          Web: {
            "node.example.ts.net:5191": {
              Handlers: { "/": { Proxy: "http://127.0.0.1:5190" } },
            },
          },
        }),
    });
    const c = byId((await svc.check(0)).checks, "tailscale");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_tailscale_not_serving");
  });
  // The regression this closes: a host that refuses Shepherd's serve-config writes usually
  // STILL has a working HUD mapping (written earlier with root), so the serve-status read
  // succeeds and the row used to report `ok` while every preview registration was denied —
  // a green dashboard over a dead feature. healthyDeps() serves config.port, so this asserts
  // the denial verdict wins over an otherwise-healthy status.
  it("tailscale: warning when serve config is denied, even though config.port is served", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      previewServeDenied: () => true,
    });
    const c = byId((await svc.check(0)).checks, "tailscale");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_tailscale_serve_denied");
  });
  it("tailscale: not-logged-in still outranks a denial verdict", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      resolveHost: async () => null,
      previewServeDenied: () => true,
    });
    const c = byId((await svc.check(0)).checks, "tailscale");
    expect(c.state).toBe("error");
    expect(c.hintKey).toBe("diagnostics_hint_tailscale_missing");
  });
  it("tailscale: ok when serve config is not denied (default dep keeps today's behavior)", async () => {
    const svc = new DiagnosticsService({ ...healthyDeps(), previewServeDenied: () => false });
    const c = byId((await svc.check(0)).checks, "tailscale");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_tailscale_ok");
  });
  // The dep is asked fresh on every run and may answer asynchronously (the wired
  // implementation re-verifies a latched denial against tailscaled). Without this, a
  // re-check after `tailscale set --operator=$USER` kept reporting the stale verdict and
  // the row could never go green from the settings panel.
  it("tailscale: an async dep that clears the denial lets the row go green on a re-check", async () => {
    let denied = true;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      previewServeDenied: async () => denied,
    });
    const first = byId((await svc.check(0)).checks, "tailscale");
    expect(first.state).toBe("warning");
    expect(first.hintKey).toBe("diagnostics_hint_tailscale_serve_denied");

    denied = false;
    const second = byId((await svc.check(0)).checks, "tailscale");
    expect(second.state).toBe("ok");
    expect(second.hintKey).toBe("diagnostics_hint_tailscale_ok");
  });
  it("tailscale: never forwards raw serve-status text", async () => {
    const secret = "SECRET-SERVE-LINE-127.0.0.1";
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      // Embed the secret inside a JSON value (a Proxy URL path) to verify it never leaks out
      runServeStatus: async () =>
        JSON.stringify({
          Web: {
            "node.example.ts.net:5191": {
              Handlers: { "/": { Proxy: `http://127.0.0.1:5190/${secret}` } },
            },
          },
        }),
    });
    const c = byId((await svc.check(0)).checks, "tailscale");
    expect(JSON.stringify(c)).not.toContain("SECRET-SERVE-LINE");
    assertPure(c);
  });
  it("tailscale: ok when HUD is fronted by a Tailscale Service (Services → svc:shepherd → localhost:7330)", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runServeStatus: async () =>
        JSON.stringify({
          Services: {
            "svc:shepherd": {
              TCP: { "443": { HTTPS: true } },
              Web: {
                "shepherd.example.ts.net:443": {
                  Handlers: { "/": { Proxy: "http://localhost:7330" } },
                },
              },
            },
          },
        }),
    });
    const c = byId((await svc.check(0)).checks, "tailscale");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_tailscale_ok");
    assertPure(c);
  });
});

describe("entire_secret (#4763)", () => {
  const h = (expiry: EntireExpiry, daysLeft: number | null, host = "a.entire.io") => ({
    host,
    secretValid: true,
    expiry,
    daysLeft,
  });
  const row = async (readEntireHosts?: DiagnosticsDeps["readEntireHosts"]) => {
    const snap = await new DiagnosticsService({ ...healthyDeps(), readEntireHosts }).check(1);
    return snap.checks.find((c) => c.id === "entire_secret");
  };

  it("is omitted without an Entire host, and never a false ok when the file is unreadable", async () => {
    expect(await row()).toBeUndefined();
    expect(await row(async () => [])).toBeUndefined();
    const unreadable = await row(async () => {
      throw new Error("unreadable");
    });
    expect(unreadable).toMatchObject({
      state: "optional",
      hintKey: "diagnostics_hint_entire_secret_uninspectable",
    });
  });

  it("grades by expiry and names the most urgent host", async () => {
    expect(await row(async () => [h("ok", 15)])).toMatchObject({ state: "ok" });
    expect(await row(async () => [h("soon", 14)])).toMatchObject({
      state: "warning",
      hintParams: { host: "a.entire.io", days: "14" },
    });
    expect(await row(async () => [h("ok", 80), h("unknown", null, "b.entire.io")])).toMatchObject({
      state: "optional",
      hintParams: { host: "b.entire.io" },
    });
    const mixed = [h("soon", 9), h("soon", 2, "b.entire.io"), h("expired", 0, "c.entire.io")];
    expect(await row(async () => mixed)).toMatchObject({
      state: "error",
      hintParams: { host: "c.entire.io" },
    });
    expect(classifyEntireSecret(mixed.slice(0, 2))?.hintParams?.host).toBe("b.entire.io");
  });

  it("reports a malformed secret as an error, whatever its date says", async () => {
    const broken = { ...h("ok", 80, "b.entire.io"), secretValid: false };
    expect(await row(async () => [h("expired", 0), broken])).toMatchObject({
      state: "error",
      hintKey: "diagnostics_hint_entire_secret_malformed",
      hintParams: { host: "b.entire.io" },
    });
  });
});

describe("postgres diagnostics (#4232)", () => {
  const on = {
    enabled: true as const,
    docker: true as const,
    image: true,
    container: "stopped" as const,
    ready: false,
    drift: false,
  };
  it("classifies each server state", () => {
    expect(classifyPostgres({ enabled: false })).toBeNull();
    const hint = (s: Parameters<typeof classifyPostgres>[0]) => {
      const c = classifyPostgres(s)!;
      return `${c.state}:${c.hintKey.replace("diagnostics_hint_postgres_", "")}`;
    };
    expect(hint({ enabled: true, docker: false })).toBe("error:docker");
    expect(hint(on)).toBe("ok:stopped");
    expect(hint({ ...on, image: false, container: "missing" })).toBe("ok:image");
    expect(hint({ ...on, container: "running", ready: true })).toBe("ok:running");
    expect(hint({ ...on, container: "running", ready: false })).toBe("warning:unhealthy");
    expect(hint({ ...on, drift: true })).toBe("warning:drift");
  });

  it("omits the row while off or unwired; a failed read is optional", async () => {
    const ids = async (readPostgres?: () => Promise<any>) =>
      (await new DiagnosticsService({ ...healthyDeps(), readPostgres }).check(0)).checks.map(
        (c) => c.id,
      );
    expect(await ids()).not.toContain("postgres");
    expect(await ids(async () => ({ enabled: false }))).not.toContain("postgres");
    expect(await ids(async () => on)).toContain("postgres");
    const snap = await new DiagnosticsService({
      ...healthyDeps(),
      readPostgres: async () => {
        throw new Error("boom");
      },
    }).check(0);
    expect(byId(snap.checks, "postgres")).toMatchObject({ state: "optional" });
  });
});

describe("compose cleanup diagnostics", () => {
  it.each([0, 3])(
    "reports %s orphan projects without offering a destructive fix",
    async (count) => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        readComposeOrphans: async () => count,
      });
      const snap = await svc.check(0);
      const row = byId(snap.checks, "docker_compose");
      expect(row).toEqual({
        id: "docker_compose",
        state: count ? "warning" : "ok",
        hintKey: "diagnostics_hint_docker_compose_count",
        hintParams: { count: String(count) },
      });
      assertPure(row);
      expect(snap.overall).toBe(count ? "warning" : "ok");
    },
  );

  it.each(["unwired", "null", "reject"])("degrades unavailable %s to optional", async (mode) => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readComposeOrphans:
        mode === "unwired"
          ? undefined
          : async () => {
              if (mode === "reject") throw new Error("unavailable");
              return null;
            },
    });
    const snap = await svc.check(0);
    expect(byId(snap.checks, "docker_compose")).toEqual({
      id: "docker_compose",
      state: "optional",
      hintKey: "diagnostics_hint_docker_compose_unavailable",
    });
    expect(snap.overall).toBe("ok");
  });
});

// ── gh probe: repo-mode-aware downgrade ──────────────────────────────────────
describe("DiagnosticsService gh probe repo-mode awareness", () => {
  it("gh failure + anyForgeRepo=false → warning + not_required hint", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runGhAuth: async () => {
        throw new Error("not authenticated");
      },
      anyForgeRepo: () => false,
    });
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_gh_not_required");
    assertPure(c);
  });

  it("gh ENOENT + anyForgeRepo=false → warning + not_required hint", async () => {
    const enoent = Object.assign(new Error("gh not found"), { code: "ENOENT" });
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runGhAuth: async () => {
        throw enoent;
      },
      anyForgeRepo: () => false,
    });
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_gh_not_required");
    assertPure(c);
  });

  it("gh ENOENT + anyForgeRepo=true → error + gh_missing hint (unchanged)", async () => {
    const enoent = Object.assign(new Error("gh not found"), { code: "ENOENT" });
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runGhAuth: async () => {
        throw enoent;
      },
      anyForgeRepo: () => true,
    });
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("error");
    expect(c.hintKey).toBe("diagnostics_hint_gh_missing");
    assertPure(c);
  });

  it("gh auth failure + anyForgeRepo=true → error (unchanged behavior)", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runGhAuth: async () => {
        throw new Error("not logged in");
      },
      anyForgeRepo: () => true,
    });
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("error");
    expect(c.hintKey).toBe("diagnostics_hint_gh_not_authenticated");
    assertPure(c);
  });
});

// ── gh probe: bounded retry + disposition-based classification (#623 follow-up) ──
// The reported bug: a transiently slow `gh auth status` (keyring/D-Bus stall, cold gh)
// timed out and was rendered as a hard "not logged in". These lock in that a KILLED
// (timed-out) probe retries and, if still stalling, reports the soft `gh_unverified`
// warning — while a real non-zero EXIT (logout / invalid token) still errors.
describe("DiagnosticsService gh probe retry + classification", () => {
  const timeoutErr = () =>
    Object.assign(new Error("gh auth status timed out"), { killed: true, signal: "SIGTERM" });

  it("timeout (killed) on every attempt → warning + gh_unverified (no false auth error)", async () => {
    let calls = 0;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runGhAuth: async () => {
        calls++;
        throw timeoutErr();
      },
    });
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_gh_unverified");
    expect(calls).toBe(GH_PROBE_ATTEMPTS); // retried the full budget before giving up
    assertPure(c);
  });

  it("retries a transient timeout and recovers → ok", async () => {
    let calls = 0;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runGhAuth: async () => {
        calls++;
        if (calls === 1) throw timeoutErr();
        // second attempt succeeds
      },
    });
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_gh_ok");
    expect(calls).toBe(2);
  });

  it("persistent non-zero EXIT (gh rendered a verdict) → error + gh_not_authenticated, not retried", async () => {
    let calls = 0;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runGhAuth: async () => {
        // a real logged-out / invalid-token `gh auth status` exits non-zero with NO kill
        // signal — the disposition that marks a genuine, actionable auth failure.
        calls++;
        throw Object.assign(new Error("exit 1"), { code: 1 });
      },
    });
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("error");
    expect(c.hintKey).toBe("diagnostics_hint_gh_not_authenticated");
    expect(calls).toBe(1); // deterministic verdict — probed once, no wasted retry
    assertPure(c);
  });

  it("timeout + anyForgeRepo=false → warning + not_required, no unverified log", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runGhAuth: async () => {
          throw timeoutErr();
        },
        anyForgeRepo: () => false,
      });
      const c = byId((await svc.check(0)).checks, "gh");
      expect(c.state).toBe("warning");
      expect(c.hintKey).toBe("diagnostics_hint_gh_not_required");
      // the warning never surfaces on a lightweight-only host → no scary log either.
      const logged = warn.mock.calls.flat().map(String).join(" ");
      expect(logged).not.toContain("could not be verified");
      assertPure(c);
    } finally {
      warn.mockRestore();
    }
  });

  it("unverified path logs only the disposition — never stderr / account identity", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runGhAuth: async () => {
          // pack identity-looking text into message + stderr; it must NOT reach the log.
          throw Object.assign(new Error("Logged in to github.com account secret-user"), {
            killed: true,
            signal: "SIGTERM",
            stderr: "Token: gho_secrettoken00000 account secret-user",
          });
        },
      });
      const c = byId((await svc.check(0)).checks, "gh");
      expect(c.hintKey).toBe("diagnostics_hint_gh_unverified");
      const logged = warn.mock.calls.flat().map(String).join(" ");
      expect(logged).toContain("could not be verified");
      expect(logged).not.toContain("secret-user");
      expect(logged).not.toContain("gho_secrettoken");
    } finally {
      warn.mockRestore();
    }
  });
});

// ── git_mergetree capability check ───────────────────────────────────────────
describe("DiagnosticsService git_mergetree capability check", () => {
  it("git_mergetree absent when no lightweight repos (default)", async () => {
    const svc = new DiagnosticsService(healthyDeps());
    const snap = await svc.check(0);
    expect(snap.checks.find((c) => c.id === "git_mergetree")).toBeUndefined();
  });

  it("git_mergetree absent when anyLightweightRepo=false", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      anyLightweightRepo: () => false,
    });
    const snap = await svc.check(0);
    expect(snap.checks.find((c) => c.id === "git_mergetree")).toBeUndefined();
  });

  it("git_mergetree ok for git 2.40.0 with lightweight repo", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, git: "git version 2.40.0" }),
      anyLightweightRepo: () => true,
    });
    const c = byId((await svc.check(0)).checks, "git_mergetree");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_gitcap_ok");
    assertPure(c);
  });

  it("git_mergetree warning for git 2.37.0 with lightweight repo", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, git: "git version 2.37.0" }),
      anyLightweightRepo: () => true,
    });
    const c = byId((await svc.check(0)).checks, "git_mergetree");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_gitcap_old");
    assertPure(c);
  });

  it("git_mergetree ok at exactly git 2.38 (boundary)", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, git: "git version 2.38.0" }),
      anyLightweightRepo: () => true,
    });
    const c = byId((await svc.check(0)).checks, "git_mergetree");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_gitcap_ok");
  });

  it("git_mergetree check appears in overall snapshot with lightweight repos", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, git: "git version 2.40.0" }),
      anyLightweightRepo: () => true,
    });
    const snap = await svc.check(0);
    expect(snap.checks).toHaveLength(18);
    expect(snap.checks.map((c) => c.id).sort()).toEqual([
      "bun",
      "chromium",
      "claude",
      "claude_trust",
      "codex",
      "docker_compose",
      "gh",
      "git",
      "git_mergetree",
      "herdr",
      "herdr_health",
      "host_capacity",
      "node",
      "preview_probes",
      "sandbox_egress",
      "sandbox_membrane",
      "tailscale",
      "tmp_inodes",
    ]);
  });
});

// ── sandbox_egress check (#3459) ────────────────────────────────────────────────
describe("classifySandboxEgress", () => {
  const facts = (o: Partial<SandboxEgressFacts> = {}): SandboxEgressFacts => ({
    sandboxBackend: "bwrap",
    egress: { backend: null, missingTools: ["slirp4netns", "dnsmasq"] },
    autonomousRepos: [],
    ...o,
  });

  it("ok when the egress self-test passes", () => {
    expect(
      classifySandboxEgress(facts({ egress: { backend: "slirp4netns", missingTools: [] } })),
    ).toEqual({ id: "sandbox_egress", state: "ok", hintKey: "diagnostics_hint_sandbox_egress_ok" });
  });

  it("warning naming the missing tools when no repo is autonomous", () => {
    expect(classifySandboxEgress(facts())).toEqual({
      id: "sandbox_egress",
      state: "warning",
      hintKey: "diagnostics_hint_sandbox_egress_missing",
      hintParams: { tools: "slirp4netns, dnsmasq" },
    });
  });

  it("error naming tools AND affected repos when a repo is autonomous", () => {
    expect(classifySandboxEgress(facts({ autonomousRepos: ["hundesport", "site"] }))).toEqual({
      id: "sandbox_egress",
      state: "error",
      hintKey: "diagnostics_hint_sandbox_egress_missing_blocking",
      hintParams: { tools: "slirp4netns, dnsmasq", repos: "hundesport, site" },
    });
  });

  it("self-test failure with all tools present: warning, or error with repos", () => {
    const selftest = { backend: null, missingTools: [] };
    expect(classifySandboxEgress(facts({ egress: selftest }))).toEqual({
      id: "sandbox_egress",
      state: "warning",
      hintKey: "diagnostics_hint_sandbox_egress_selftest",
    });
    expect(
      classifySandboxEgress(facts({ egress: selftest, autonomousRepos: ["hundesport"] })),
    ).toEqual({
      id: "sandbox_egress",
      state: "error",
      hintKey: "diagnostics_hint_sandbox_egress_selftest_blocking",
      hintParams: { repos: "hundesport" },
    });
  });

  it("omitted on a host with no bwrap backend", () => {
    expect(classifySandboxEgress(facts({ sandboxBackend: null, egress: null }))).toBeNull();
  });

  it("service: unwired read → optional/uninspectable row, never a false ok", async () => {
    const deps = healthyDeps();
    delete deps.readSandboxEgress;
    const c = byId((await new DiagnosticsService(deps).check(0)).checks, "sandbox_egress");
    expect(c).toEqual({
      id: "sandbox_egress",
      state: "optional",
      hintKey: "diagnostics_hint_sandbox_egress_uninspectable",
    });
  });

  it("service: blocking facts → error row right after sandbox_membrane, guidance-only", async () => {
    const snap = await new DiagnosticsService({
      ...healthyDeps(),
      readSandboxEgress: async () => facts({ autonomousRepos: ["hundesport"] }),
    }).check(0);
    const ids = snap.checks.map((c) => c.id);
    expect(ids.indexOf("sandbox_egress")).toBe(ids.indexOf("sandbox_membrane") + 1);
    const c = byId(snap.checks, "sandbox_egress");
    expect(c.state).toBe("error");
    expect(c.remediation).toBeUndefined();
    expect(snap.overall).toBe("error");
  });

  it("service: no bwrap backend → no row", async () => {
    const snap = await new DiagnosticsService({
      ...healthyDeps(),
      readSandboxEgress: async () => facts({ sandboxBackend: null, egress: null }),
    }).check(0);
    expect(snap.checks.some((c) => c.id === "sandbox_egress")).toBe(false);
  });
});

describe("chromium (Shared Browser binary)", () => {
  it("ok when a binary resolves", async () => {
    const c = byId((await new DiagnosticsService(healthyDeps()).check(0)).checks, "chromium");
    expect(c).toEqual({ id: "chromium", state: "ok", hintKey: "diagnostics_hint_chromium_ok" });
  });

  it("optional (no pip degrade, no remediation) when missing and no repo enables it", async () => {
    const svc = new DiagnosticsService({ ...healthyDeps(), resolveChromium: async () => null });
    const snap = await svc.check(0);
    const c = byId(snap.checks, "chromium");
    expect(c).toEqual({
      id: "chromium",
      state: "optional",
      hintKey: "diagnostics_hint_chromium_optional",
    });
    expect(snap.overall).toBe("ok");
    // The optional hint carries no command, so the onboarding harness never installs a browser.
    expect(REMEDIATIONS.diagnostics_hint_chromium_optional).toBeUndefined();
  });

  it("warning when missing and some repo has the Shared Browser enabled — guidance-only", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      resolveChromium: async () => null,
      anySharedBrowserEnabled: () => true,
    });
    const snap = await svc.check(0);
    const c = byId(snap.checks, "chromium");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_chromium_missing");
    expect("remediation" in c).toBe(false);
    assertPure(c);
    expect(snap.overall).toBe("warning");
  });

  it("a rejected lookup lands on the same missing verdict", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      resolveChromium: async () => {
        throw new Error("boom");
      },
      anySharedBrowserEnabled: () => true,
    });
    const c = byId((await svc.check(0)).checks, "chromium");
    expect(c.hintKey).toBe("diagnostics_hint_chromium_missing");
  });
});

describe("resolveChromiumBinary", () => {
  const withBinDir = async (names: string[], fn: (dir: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), "shepherd-chromium-"));
    try {
      for (const name of names) {
        writeFileSync(join(dir, name), "#!/bin/sh\n");
        chmodSync(join(dir, name), 0o755);
      }
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("finds the first candidate on PATH, in launcher order", async () => {
    await withBinDir(["google-chrome", "chromium-browser"], async (dir) => {
      expect(await resolveChromiumBinary({ PATH: dir })).toBe(join(dir, "google-chrome"));
    });
  });

  it("null when no candidate is on PATH", async () => {
    await withBinDir([], async (dir) => {
      expect(await resolveChromiumBinary({ PATH: dir })).toBeNull();
    });
  });

  it("SHEPHERD_CHROMIUM_BIN wins, and a broken override does not fall back to PATH", async () => {
    await withBinDir(["chromium", "custom"], async (dir) => {
      const custom = join(dir, "custom");
      expect(await resolveChromiumBinary({ PATH: dir, SHEPHERD_CHROMIUM_BIN: custom })).toBe(
        custom,
      );
      expect(
        await resolveChromiumBinary({ PATH: dir, SHEPHERD_CHROMIUM_BIN: join(dir, "nope") }),
      ).toBeNull();
    });
  });

  it("ignores a non-executable file", async () => {
    await withBinDir([], async (dir) => {
      writeFileSync(join(dir, "chromium"), "");
      expect(await resolveChromiumBinary({ PATH: dir })).toBeNull();
    });
  });
});

describe("DiagnosticsService timeout discipline", () => {
  it("a never-resolving probe still settles the batch to its non-OK fallback", async () => {
    // herdr's runVersion hangs forever — simulate by rejecting after the wrapper
    // would have timed out. Here we reject to model the timeout's effect: the probe
    // resolves to its defined fallback, the batch is NOT rejected.
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: async (bin, args) => {
        if (bin === "herdr") throw new Error("timed out");
        return versionRunner({ ...HEALTHY_VERSIONS })!(bin, args);
      },
    });
    const snap = await svc.check(0); // must resolve, not reject
    const herdr = byId(snap.checks, "herdr");
    expect(herdr.state).toBe("error");
    expect(herdr.hintKey).toBe("diagnostics_hint_herdr_missing");
    // the other probes are unaffected.
    expect(byId(snap.checks, "git").state).toBe("ok");
  });
});

describe("DiagnosticsService overall (worst-of)", () => {
  it("one error among warnings ⇒ error", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({
        ...HEALTHY_VERSIONS,
        bun: "1.0.0", // warning
        herdr: new Error("missing"), // error
      }),
    });
    const snap = await svc.check(0);
    expect(byId(snap.checks, "bun").state).toBe("warning");
    expect(byId(snap.checks, "herdr").state).toBe("error");
    expect(snap.overall).toBe("error");
  });
  it("warnings only ⇒ warning", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, node: "v18.0.0" }),
    });
    const snap = await svc.check(0);
    expect(snap.overall).toBe("warning");
  });
  it("all ok ⇒ ok", async () => {
    const svc = new DiagnosticsService(healthyDeps());
    expect((await svc.check(0)).overall).toBe("ok");
  });
});

describe("DiagnosticsService TTL caching", () => {
  it("current() returns the cached snapshot inside the TTL window", async () => {
    let calls = 0;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: async (bin, args) => {
        if (bin === "git") calls++;
        return versionRunner({ ...HEALTHY_VERSIONS })!(bin, args);
      },
    });
    const first = await svc.current(1000);
    const cached = await svc.current(1000 + DIAGNOSTICS_TTL_MS - 1);
    expect(cached).toBe(first); // same object — not re-run
    expect(calls).toBe(1);
  });
  it("current() re-checks once the TTL expires", async () => {
    let calls = 0;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: async (bin, args) => {
        if (bin === "git") calls++;
        return versionRunner({ ...HEALTHY_VERSIONS })!(bin, args);
      },
    });
    await svc.current(1000);
    const fresh = await svc.current(1000 + DIAGNOSTICS_TTL_MS);
    expect(fresh.generatedAt).toBe(1000 + DIAGNOSTICS_TTL_MS);
    expect(calls).toBe(2);
  });
  it("check() always re-runs regardless of TTL", async () => {
    let calls = 0;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: async (bin, args) => {
        if (bin === "git") calls++;
        return versionRunner({ ...HEALTHY_VERSIONS })!(bin, args);
      },
    });
    await svc.check(1000);
    await svc.check(1000); // same `now`, still re-runs
    expect(calls).toBe(2);
  });
});

describe("DiagnosticsService remediation annotation", () => {
  it("check() sets remediation on a non-ok auto-fixable check, absent on ok checks", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, herdr: new Error("ENOENT") }),
    });
    const snap = await svc.check(0);
    const herdr = byId(snap.checks, "herdr");
    expect(herdr.state).toBe("error");
    expect(herdr.remediation).toBe(REMEDIATIONS.diagnostics_hint_herdr_missing!);
    assertPure(herdr);
    // a guidance-only hint (#3338) carries no auto-fix remediation
    const bunMissing = await new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, bun: new Error("ENOENT") }),
    }).check(0);
    expect("remediation" in byId(bunMissing.checks, "bun")).toBe(false);
    // every ok check stays bare (no remediation key)
    for (const c of snap.checks) {
      if (c.state === "ok") expect("remediation" in c).toBe(false);
    }
  });

  it("check() does NOT set remediation on guidance-only tailscale (even when error)", async () => {
    const svc = new DiagnosticsService({ ...healthyDeps(), resolveHost: async () => null });
    const c = byId((await svc.check(0)).checks, "tailscale");
    expect(c.state).toBe("error");
    expect(c.hintKey).toBe("diagnostics_hint_tailscale_missing");
    expect("remediation" in c).toBe(false);
    assertPure(c);
  });
});

describe("DiagnosticsService.fix", () => {
  it("reserves herdr maintenance through diagnosis and remediation, excluding updates and repairs", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let remediations = 0;
    const diagnostics = new DiagnosticsService({
      ...healthyDeps(),
      runHerdrLiveness: async () => {
        throw new Error("offline");
      },
      runRemediation: async () => {
        remediations++;
        await pending;
      },
    });
    const updates = new HerdrUpdateService({ versionRunner: () => "herdr 0.9.0" });
    const fixing = diagnostics.fix("herdr", 0);
    try {
      expect(maintenance.active).toBe(true);
      expect(updates.apply()).toEqual({ started: false });
      expect(
        await updates.restartServer({ installedVersion: "0.9.0", serverVersion: "0.8.2" }),
      ).toMatchObject({ started: false, error: "in_progress" });
      await expect(diagnostics.fix("herdr", 0)).rejects.toThrow("maintenance");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(remediations).toBe(1);
    } finally {
      release();
      await fixing;
    }
    expect(maintenance.active).toBe(false);
  });

  it("happy path: runs the verbatim command, re-probes, returns the fresh snapshot", async () => {
    let installed = false;
    const calls: string[] = [];
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      // herdr missing until the remediation "installs" it, then healthy.
      runVersion: async (bin, args) => {
        if (bin === "herdr" && !installed) throw new Error("ENOENT");
        if (bin === "bun") {
          return "1.3.10";
        }
        return versionRunner({ ...HEALTHY_VERSIONS })!(bin, args);
      },
      runRemediation: async (cmd) => {
        calls.push(cmd);
        installed = true;
      },
    });
    const snap = await svc.fix("herdr", 0);
    expect(calls).toEqual([REMEDIATIONS.diagnostics_hint_herdr_missing!]);
    expect(byId(snap.checks, "herdr").state).toBe("ok");
  });

  // #1578: the outdated remediation runs `herdr update --handoff`. Success is NOT the shell's
  // exit code (`herdr update` exits 0 even when it did nothing) — it is fix()'s RE-PROBE of
  // `herdr --version`. These pin that the re-probe is the real verifier, since the running
  // server's version is only exposed over the herdr socket, never a CLI verb the shell can read.
  it("herdr outdated: a no-op update leaves the binary old → re-probe still `warning` (no false ok, #1578)", async () => {
    const calls: string[] = [];
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      // Binary stays 0.5.0 across the fix (the remediation was a no-op / couldn't update).
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, herdr: "herdr 0.5.0" }),
      runRemediation: async (cmd) => {
        calls.push(cmd);
      },
    });
    const snap = await svc.fix("herdr", 0);
    expect(calls).toEqual([REMEDIATIONS.diagnostics_hint_herdr_outdated!]);
    const herdr = byId(snap.checks, "herdr");
    expect(herdr.state).toBe("warning");
    expect(herdr.hintKey).toBe("diagnostics_hint_herdr_outdated");
  });

  it("herdr outdated: a successful update bumps the binary → re-probe `ok` (#1578)", async () => {
    let updated = false;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      // Old until the remediation "updates" it, then above the floor (and still supported —
      // 0.7.5+ is unsupported and would re-probe as an error, not ok; see #1889).
      runVersion: async (bin, args) => {
        if (bin === "herdr") return updated ? "herdr 0.7.4" : "herdr 0.5.0";
        return versionRunner({ ...HEALTHY_VERSIONS })!(bin, args);
      },
      runRemediation: async () => {
        updated = true;
      },
    });
    const snap = await svc.fix("herdr", 0);
    const herdr = byId(snap.checks, "herdr");
    expect(herdr.state).toBe("ok");
    expect(herdr.hintKey).toBe("diagnostics_hint_herdr_ok");
  });

  it("throws for an unknown checkId (runner never called)", async () => {
    let called = false;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runRemediation: async () => {
        called = true;
      },
    });
    await expect(svc.fix("nope", 0)).rejects.toThrow("unknown check nope");
    expect(called).toBe(false);
  });

  it("throws for a guidance-only check (tailscale) — runner not called", async () => {
    let called = false;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      resolveHost: async () => null, // tailscale → error, hintKey tailscale_missing
      runRemediation: async () => {
        called = true;
      },
    });
    await expect(svc.fix("tailscale", 0)).rejects.toThrow("no remediation for tailscale");
    expect(called).toBe(false);
  });

  it("propagates a runner rejection (fail-closed)", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runVersion: versionRunner({ ...HEALTHY_VERSIONS, herdr: new Error("ENOENT") }),
      runRemediation: async () => {
        throw new Error("remediation exited 1");
      },
    });
    await expect(svc.fix("herdr", 0)).rejects.toThrow("remediation exited 1");
  });

  // ── claude_trust (#1683): code-fix dispatch by hintKey — seeds trust, no shell command ──
  it("claude_trust: seeds folder trust then re-probe flips to ok", async () => {
    let seeded = false;
    let trustCalls = 0;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readClaudeTrusted: async () => seeded, // untrusted until the seed
      trustClaude: async () => {
        trustCalls++;
        seeded = true;
      },
    });
    const snap = await svc.fix("claude_trust", 0);
    expect(trustCalls).toBe(1);
    const c = byId(snap.checks, "claude_trust");
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_claude_trust_ok");
  });
  it("claude_trust: read-gated — skips the seed write when already trusted at fix time", async () => {
    let reads = 0;
    let trustCalls = 0;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      // Untrusted on the first (probe) read so the untrusted check exists; trusted by the
      // gate read (seeded meanwhile) → the write must be skipped, no clobber of live state.
      readClaudeTrusted: async () => reads++ > 0,
      trustClaude: async () => {
        trustCalls++;
      },
    });
    const snap = await svc.fix("claude_trust", 0);
    expect(trustCalls).toBe(0);
    expect(byId(snap.checks, "claude_trust").state).toBe("ok");
  });
});

// ── host_capacity one-click fix (#1839): code-fix dispatch by fixActionKey ──
describe("host_capacity fix() dispatch", () => {
  const GIB = 1024 ** 3;
  const userUnbounded = (o: Partial<HostCapacityFacts> = {}): HostCapacityFacts => ({
    unit: "shepherd.service",
    userScope: true,
    limited: false,
    herdrLimited: false,
    swap: null,
    pressure: null,
    memTotal: 32 * GIB,
    cpuCount: 8,
    ...o,
  });

  it("applies the carried units + values, then the re-probe flips to ok", async () => {
    let bounded = false;
    const applied: Array<{ units: string[]; limits: { memoryHigh: string; cpuQuota: string } }> =
      [];
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readHostResources: async () =>
        bounded ? userUnbounded({ limited: true, herdrLimited: true }) : userUnbounded(),
      applyHostLimits: async (units, limits) => {
        applied.push({ units, limits });
        bounded = true;
      },
    });
    const snap = await svc.fix("host_capacity", 0);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.units).toEqual(["shepherd.service", "herdr.service"]);
    expect(applied[0]?.limits).toEqual({ memoryHigh: "27G", cpuQuota: "700%" });
    expect(byId(snap.checks, "host_capacity").state).toBe("ok");
  });

  it("no-stomp: Shepherd already bounded → applies only herdr.service", async () => {
    let units: string[] = [];
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readHostResources: async () => userUnbounded({ limited: true, herdrLimited: false }),
      applyHostLimits: async (u) => {
        units = u;
      },
    });
    await svc.fix("host_capacity", 0);
    expect(units).toEqual(["herdr.service"]);
  });

  it("both code-fix paths coexist: fixActionKey routes host_capacity, hintKey routes claude_trust", async () => {
    let trustCalls = 0;
    let applyCalls = 0;
    const deps = {
      ...healthyDeps(),
      readClaudeTrusted: async () => false, // untrusted → claude_trust warning with fixActionKey
      trustClaude: async () => {
        trustCalls++;
      },
      readHostResources: async () => userUnbounded(),
      applyHostLimits: async () => {
        applyCalls++;
      },
    };
    const svc = new DiagnosticsService(deps);
    await svc.fix("host_capacity", 0);
    expect(applyCalls).toBe(1);
    expect(trustCalls).toBe(0); // host_capacity fix did NOT touch the trust path
    await svc.fix("claude_trust", 0);
    expect(trustCalls).toBe(1);
    expect(applyCalls).toBe(1); // claude_trust fix did NOT re-run the host limits
  });

  it("a system-scoped unbounded check has no fix → fix() throws no remediation", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readHostResources: async () => userUnbounded({ userScope: false, herdrLimited: null }),
      applyHostLimits: async () => {
        throw new Error("should not be called");
      },
    });
    await expect(svc.fix("host_capacity", 0)).rejects.toThrow("no remediation for host_capacity");
  });
});

// The real spawn-based runner — the riskiest code (detached group, timeout SIGKILL,
// double-settle guard). Exercised here against actual short-lived `sh` commands; the
// timeout path uses an injected tiny budget so it doesn't wait the real 120s.
describe("defaultRunRemediation (real spawn)", () => {
  it("resolves when the command exits 0", async () => {
    await expect(defaultRunRemediation("exit 0")).resolves.toBeUndefined();
  });

  it("rejects with the exit code on non-zero exit", async () => {
    await expect(defaultRunRemediation("exit 3")).rejects.toThrow("remediation exited 3");
  });

  it("times out and group-kills a long-running command", async () => {
    // `sleep 30` would outlive the test; the 50ms budget fires the timeout path,
    // SIGKILLs the process group, and rejects — proving the budget is honored.
    await expect(defaultRunRemediation("sleep 30", 50)).rejects.toThrow("remediation timed out");
  });
});

// ── gh probe: the REAL anyForgeRepo closure over a real filesystem + store ────
// Regression guard for the onboarding-harness gh DETECTION GAP (#860): the gh
// scenarios seed a bare repo dir so anyForgeRepo()→true and the probe surfaces
// `error` (not the post-#819 no-repo `warning`). The stubbed `anyForgeRepo: () =>
// true/false` tests above never prove that a bare, never-configured directory
// actually resolves to forge — this exercises the exact closure src/index.ts wires
// (listRepos(repoRoot).some(r => store.getRepoConfig(r.path).repoMode === "forge"))
// against the real listRepos + SessionStore, the mechanism the harness fix relies on.
describe("DiagnosticsService gh probe — real anyForgeRepo closure (bare repo dir)", () => {
  // Build the literal index.ts closure over `root`, backed by a fresh in-memory store.
  function forgeClosure(root: string): () => boolean {
    const store = new SessionStore(":memory:");
    return () => listRepos(root).some((r) => store.getRepoConfig(r.path).repoMode === "forge");
  }

  function withRepoRoot(make: (root: string) => void): string {
    const root = mkdtempSync(join(tmpdir(), "shep-diag-gh-"));
    make(root);
    return root;
  }

  it("a bare non-git subdir (no DB row) resolves to forge → closure true", () => {
    const root = withRepoRoot((r) => mkdirSync(join(r, "forge-repo")));
    expect(forgeClosure(root)()).toBe(true);
  });

  it("an empty repoRoot resolves to no forge repo → closure false (pre-fix premise)", () => {
    const root = withRepoRoot(() => {});
    expect(forgeClosure(root)()).toBe(false);
  });

  it("gh auth failure + bare forge dir present → error (gh_not_authenticated)", async () => {
    const root = withRepoRoot((r) => mkdirSync(join(r, "forge-repo")));
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runGhAuth: async () => {
        throw new Error("not authenticated");
      },
      anyForgeRepo: forgeClosure(root),
    });
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("error");
    expect(c.hintKey).toBe("diagnostics_hint_gh_not_authenticated");
    assertPure(c);
  });

  it("gh ENOENT + bare forge dir present → error (gh_missing)", async () => {
    const root = withRepoRoot((r) => mkdirSync(join(r, "forge-repo")));
    const enoent = Object.assign(new Error("gh not found"), { code: "ENOENT" });
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runGhAuth: async () => {
        throw enoent;
      },
      anyForgeRepo: forgeClosure(root),
    });
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("error");
    expect(c.hintKey).toBe("diagnostics_hint_gh_missing");
    assertPure(c);
  });

  it("non-vacuity: same gh failure with an EMPTY repoRoot → warning (not_required)", async () => {
    const root = withRepoRoot(() => {}); // no repo → closure false → downgrade
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runGhAuth: async () => {
        throw new Error("not authenticated");
      },
      anyForgeRepo: forgeClosure(root),
    });
    const c = byId((await svc.check(0)).checks, "gh");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_gh_not_required");
    assertPure(c);
  });
});

// ── adaptive background re-check cadence (nextDiagnosticsDelay) ──────────────────
// The scheduler in src/index.ts re-arms itself with this delay after every snapshot.
// A NON-steady-state `error` accelerates to the recheck interval so a transient hard error
// (herdr `offline`) self-corrects fast; `warning` and `ok` stay on the steady interval, and a
// steady-state error (`host_capacity` pressure) is EXEMPT so it never fast-polls the full
// probe fan-out onto an already-stressed host.
describe("nextDiagnosticsDelay", () => {
  const chk = (id: string, state: DiagnosticState): DiagnosticCheck => ({
    id,
    state,
    hintKey: `diagnostics_hint_${id}`,
  });
  const delay = (checks: DiagnosticCheck[]): number =>
    nextDiagnosticsDelay(checks, DIAGNOSTICS_INTERVAL_MS, DIAGNOSTICS_RECHECK_INTERVAL_MS);

  it("a transient error (herdr) accelerates to the recheck interval", () => {
    expect(delay([chk("herdr", "error"), chk("bun", "ok")])).toBe(DIAGNOSTICS_RECHECK_INTERVAL_MS);
  });

  it("all-ok / warning stay on the steady interval", () => {
    expect(delay([chk("bun", "ok"), chk("gh", "warning")])).toBe(DIAGNOSTICS_INTERVAL_MS);
  });

  it("a host_capacity-only error does NOT accelerate (steady-state exempt)", () => {
    expect(delay([chk("host_capacity", "error"), chk("bun", "ok")])).toBe(DIAGNOSTICS_INTERVAL_MS);
  });

  it("host_capacity error alongside a transient error still accelerates", () => {
    expect(delay([chk("host_capacity", "error"), chk("herdr", "error")])).toBe(
      DIAGNOSTICS_RECHECK_INTERVAL_MS,
    );
  });

  // tmp_inodes (#1862) is steady-state for two reasons: the forced sweep commonly cannot clear it
  // (the largest consumers aren't reclaimed yet), and accelerating the full probe fan-out means
  // ~10 extra fork/execs a minute on a host whose inode table — the very resource process spawning
  // needs — is already exhausted.
  it("a tmp_inodes-only error does NOT accelerate (steady-state exempt)", () => {
    expect(delay([chk("tmp_inodes", "error"), chk("bun", "ok")])).toBe(DIAGNOSTICS_INTERVAL_MS);
  });

  it("a sandbox_egress-only error does NOT accelerate (steady-state exempt)", () => {
    expect(delay([chk("sandbox_egress", "error"), chk("bun", "ok")])).toBe(DIAGNOSTICS_INTERVAL_MS);
  });

  it("tmp_inodes error alongside a transient error still accelerates (exemption is scoped)", () => {
    expect(delay([chk("tmp_inodes", "error"), chk("herdr", "error")])).toBe(
      DIAGNOSTICS_RECHECK_INTERVAL_MS,
    );
  });
});

// ── host_capacity check (#1732) ─────────────────────────────────────────────────
describe("classifyHostCapacity", () => {
  // A systemd-managed, limited, unpressured host → ok. Override per case.
  const base: HostCapacityFacts = {
    unit: "shepherd.service",
    userScope: true,
    limited: true,
    herdrLimited: true,
    swap: { total: 8_000_000_000, used: 100_000_000 },
    pressure: { memory: 0, io: 0 },
    memTotal: 32 * 1024 ** 3,
    cpuCount: 8,
  };
  const facts = (o: Partial<HostCapacityFacts>): HostCapacityFacts => ({ ...base, ...o });
  const saturated = { total: 8_000_000_000, used: 7_900_000_000 }; // ~98% used

  const cases: Array<[string, HostCapacityFacts, DiagnosticState, string]> = [
    ["limited + calm → ok", base, "ok", "diagnostics_hint_host_capacity_ok"],
    [
      "systemd, no limits → unbounded",
      facts({ limited: false }),
      "warning",
      "diagnostics_hint_host_capacity_unbounded",
    ],
    [
      "not systemd (unit null) → uninspectable",
      facts({ unit: null, limited: null }),
      "optional",
      "diagnostics_hint_host_capacity_uninspectable",
    ],
    [
      "non-Linux (all null) → uninspectable",
      {
        unit: null,
        userScope: false,
        limited: null,
        herdrLimited: null,
        swap: null,
        pressure: null,
        memTotal: null,
        cpuCount: 8,
      },
      "optional",
      "diagnostics_hint_host_capacity_uninspectable",
    ],
    [
      "unit found but limits unreadable (limited null) → uninspectable, not a false unbounded",
      facts({ limited: null }),
      "optional",
      "diagnostics_hint_host_capacity_uninspectable",
    ],
    [
      "memory PSI high → error",
      facts({ pressure: { memory: 15, io: 0 } }),
      "error",
      "diagnostics_hint_host_capacity_pressure",
    ],
    [
      "io PSI high → error",
      facts({ pressure: { memory: 0, io: 30 } }),
      "error",
      "diagnostics_hint_host_capacity_pressure",
    ],
    [
      "saturated swap + LOW PSI → NOT error (zram/proactive guard)",
      facts({ swap: saturated, pressure: { memory: 1, io: 0 } }),
      "ok",
      "diagnostics_hint_host_capacity_ok",
    ],
    [
      "saturated swap + moderate PSI (≥5) → error via corroboration",
      facts({ swap: saturated, pressure: { memory: 6, io: 0 } }),
      "error",
      "diagnostics_hint_host_capacity_pressure",
    ],
    [
      "saturated swap but no /proc/pressure → NOT error (can't corroborate)",
      facts({ swap: saturated, pressure: null }),
      "ok",
      "diagnostics_hint_host_capacity_ok",
    ],
    [
      "pressure beats unbounded (precedence)",
      facts({ limited: false, pressure: { memory: 20, io: 0 } }),
      "error",
      "diagnostics_hint_host_capacity_pressure",
    ],
    // ── herdr dimension (#1839) ──
    [
      "Shepherd bounded but herdr unbounded → warning with the DISTINCT herdr hint (durability)",
      facts({ limited: true, herdrLimited: false }),
      "warning",
      "diagnostics_hint_host_capacity_herdr_unbounded",
    ],
    [
      "both bounded (e.g. via shared slice) → ok (slice-greens: no new warning)",
      facts({ limited: true, herdrLimited: true }),
      "ok",
      "diagnostics_hint_host_capacity_ok",
    ],
    [
      "Shepherd bounded, herdr unknown (absent/system/unreadable) → ok, not a spurious warning",
      facts({ limited: true, herdrLimited: null }),
      "ok",
      "diagnostics_hint_host_capacity_ok",
    ],
    [
      "Shepherd unbounded + herdr unknown → warning off Shepherd alone (generic unbounded hint)",
      facts({ limited: false, herdrLimited: null }),
      "warning",
      "diagnostics_hint_host_capacity_unbounded",
    ],
    [
      "both unbounded → warning (generic unbounded hint)",
      facts({ limited: false, herdrLimited: false }),
      "warning",
      "diagnostics_hint_host_capacity_unbounded",
    ],
  ];

  for (const [name, f, state, hintKey] of cases) {
    it(name, () => {
      const c = classifyHostCapacity(f);
      expect(c.id).toBe("host_capacity");
      expect(c.state).toBe(state);
      expect(c.hintKey).toBe(hintKey);
      assertPure(c);
    });
  }
});

describe("host_capacity fix emission (#1839)", () => {
  const GIB = 1024 ** 3;
  const facts = (o: Partial<HostCapacityFacts>): HostCapacityFacts => ({
    unit: "shepherd.service",
    userScope: true,
    limited: false,
    herdrLimited: false,
    swap: null,
    pressure: null,
    memTotal: 32 * GIB,
    cpuCount: 8,
    ...o,
  });

  it("user-scoped, both unbounded → lists BOTH units with computed values", () => {
    const c = classifyHostCapacity(facts({ limited: false, herdrLimited: false }));
    expect(c.fixActionKey).toBe("diagnostics_fix_action_host_capacity");
    expect(c.fixActionParams).toEqual({
      units: "shepherd.service herdr.service",
      memoryHigh: "27G",
      cpuQuota: "700%",
    });
    assertPure(c);
  });

  it("no-stomp: Shepherd already bounded, herdr unbounded → lists ONLY herdr", () => {
    const c = classifyHostCapacity(facts({ limited: true, herdrLimited: false }));
    expect(c.fixActionParams?.units).toBe("herdr.service");
  });

  it("Shepherd unbounded, herdr unknown → lists ONLY Shepherd's unit", () => {
    const c = classifyHostCapacity(facts({ limited: false, herdrLimited: null }));
    expect(c.fixActionParams?.units).toBe("shepherd.service");
  });

  it("system-scoped → doc-link only, no fixActionKey", () => {
    const c = classifyHostCapacity(facts({ userScope: false, herdrLimited: null }));
    expect(c.state).toBe("warning");
    expect(c.fixActionKey).toBeUndefined();
    expect(c.fixActionParams).toBeUndefined();
  });

  it("below MIN_TUNABLE (memTotal < 6 GiB) → doc-link only, no fixActionKey", () => {
    const c = classifyHostCapacity(facts({ memTotal: 4 * GIB }));
    expect(c.state).toBe("warning");
    expect(c.fixActionKey).toBeUndefined();
  });
});

describe("proposeHostLimits (#1839)", () => {
  const GIB = 1024 ** 3;
  it("32 GiB / 8 core → 27G / 700% (reserve capped, one core for OS)", () => {
    expect(proposeHostLimits(32 * GIB, 8)).toEqual({ memoryHigh: "27G", cpuQuota: "700%" });
  });
  it("6 GiB boundary → 4G (reserve floored at 2 GiB, still ≈67% of RAM)", () => {
    expect(proposeHostLimits(6 * GIB, 8).memoryHigh).toBe("4G");
  });
  it("2-core → 170% (85% ceiling, NOT a halved 100%)", () => {
    expect(proposeHostLimits(32 * GIB, 2).cpuQuota).toBe("170%");
  });
  it("4-core → 340%", () => {
    expect(proposeHostLimits(32 * GIB, 4).cpuQuota).toBe("340%");
  });
  it("1-core → 85% (leaves 15% headroom)", () => {
    expect(proposeHostLimits(32 * GIB, 1).cpuQuota).toBe("85%");
  });
  it("very large host → reserve capped at 8 GiB", () => {
    expect(proposeHostLimits(128 * GIB, 8).memoryHigh).toBe("120G");
  });
});

describe("herdrLimitFromProps (#1839 — the not-found regression pin)", () => {
  it("absent/non-user unit (LoadState=not-found, MemoryHigh=infinity) → null, NOT false", () => {
    expect(herdrLimitFromProps({ LoadState: "not-found", MemoryHigh: "infinity" })).toBeNull();
  });
  it("masked → null", () => {
    expect(herdrLimitFromProps({ LoadState: "masked" })).toBeNull();
  });
  it("loaded + no limit → false", () => {
    expect(herdrLimitFromProps({ LoadState: "loaded", MemoryHigh: "infinity" })).toBe(false);
  });
  it("loaded + a limit → true", () => {
    expect(herdrLimitFromProps({ LoadState: "loaded", MemoryHigh: "6G" })).toBe(true);
  });
});

describe("agentSliceLimitFromProps (#3128)", () => {
  const FRAGMENT = "/home/op/.config/systemd/user/shepherd_agents.slice";
  it("shipped slice with limits → herdr's workload is bounded", () => {
    expect(
      agentSliceLimitFromProps(
        { LoadState: "loaded", FragmentPath: FRAGMENT, MemoryHigh: "40G" },
        true,
      ),
    ).toBe(true);
  });
  it("shipped slice with limits but agents not scoped (gate closed) → not bounded", () => {
    expect(
      agentSliceLimitFromProps(
        { LoadState: "loaded", FragmentPath: FRAGMENT, MemoryHigh: "40G" },
        false,
      ),
    ).toBe(false);
  });
  it("loaded but no unit file (fragment-less slice) → not bounded", () => {
    expect(
      agentSliceLimitFromProps({ LoadState: "loaded", FragmentPath: "", MemoryHigh: "40G" }, true),
    ).toBe(false);
  });
  it("unit file without limits → not bounded", () => {
    expect(
      agentSliceLimitFromProps(
        {
          LoadState: "loaded",
          FragmentPath: FRAGMENT,
          MemoryHigh: "infinity",
          MemoryMax: "infinity",
        },
        true,
      ),
    ).toBe(false);
  });
});

describe("parseMemTotal (#1839)", () => {
  it("parses MemTotal kB → bytes", () => {
    expect(parseMemTotal("MemTotal:       32768000 kB\nSwapTotal: 0 kB\n")).toBe(32768000 * 1024);
  });
  it("null when absent", () => {
    expect(parseMemTotal("SwapTotal: 0 kB\n")).toBeNull();
  });
});

describe("host_capacity parsers", () => {
  it("parseCgroupUnit: v2 user service", () => {
    expect(
      parseCgroupUnit(
        "0::/user.slice/user-1000.slice/user@1000.service/app.slice/shepherd.service\n",
      ),
    ).toEqual({ unit: "shepherd.service", userScope: true });
  });
  it("parseCgroupUnit: v2 system service (no --user)", () => {
    expect(parseCgroupUnit("0::/system.slice/shepherd.service\n")).toEqual({
      unit: "shepherd.service",
      userScope: false,
    });
  });
  it("parseCgroupUnit: a login *.scope is not a managed service", () => {
    expect(
      parseCgroupUnit(
        "0::/user.slice/user-1000.slice/user@1000.service/app.slice/foot-server.scope\n",
      ),
    ).toEqual({ unit: null, userScope: true });
  });
  it("parseCgroupUnit: cgroup v1 (no 0:: line) → null", () => {
    expect(parseCgroupUnit("12:pids:/user.slice\n11:memory:/user.slice\n")).toEqual({
      unit: null,
      userScope: false,
    });
  });

  it("hasMeaningfulLimit: all infinity → false", () => {
    const p = parseSystemctlShow(
      "MemoryHigh=infinity\nMemoryMax=infinity\nCPUQuotaPerSecUSec=infinity\nTasksMax=4915\nSlice=app.slice",
    );
    expect(p.Slice).toBe("app.slice");
    expect(hasMeaningfulLimit(p)).toBe(false);
  });
  it("hasMeaningfulLimit: MemoryMax set → true", () => {
    expect(
      hasMeaningfulLimit(parseSystemctlShow("MemoryMax=25769803776\nCPUQuotaPerSecUSec=infinity")),
    ).toBe(true);
  });
  it("hasMeaningfulLimit: CPUQuota set → true", () => {
    expect(
      hasMeaningfulLimit(parseSystemctlShow("MemoryMax=infinity\nCPUQuotaPerSecUSec=12000000")),
    ).toBe(true);
  });
  it("hasMeaningfulLimit: TasksMax alone does NOT count", () => {
    expect(
      hasMeaningfulLimit(
        parseSystemctlShow(
          "MemoryHigh=infinity\nMemoryMax=infinity\nCPUQuotaPerSecUSec=infinity\nTasksMax=100",
        ),
      ),
    ).toBe(false);
  });

  it("parsePsiAvg10: reads the some-line avg10", () => {
    expect(
      parsePsiAvg10("some avg10=12.34 avg60=5.00 avg300=1.00 total=999\nfull avg10=6.00 total=42"),
    ).toBe(12.34);
  });
  it("parsePsiAvg10: no some line → null", () => {
    expect(parsePsiAvg10("")).toBe(null);
  });
  it("parsePsiAvg10: reads the full-line avg10 on request", () => {
    expect(
      parsePsiAvg10(
        "some avg10=12.34 avg60=5.00 total=999\nfull avg10=6.50 avg60=1.00 total=42",
        "full",
      ),
    ).toBe(6.5);
    expect(parsePsiAvg10("some avg10=12.34 total=999", "full")).toBe(null);
  });
  it("parseMemAvailable: kB → bytes, null when absent", () => {
    expect(parseMemAvailable("MemTotal:       31000000 kB\nMemAvailable:    2900000 kB\n")).toBe(
      2900000 * 1024,
    );
    expect(parseMemAvailable("MemTotal:       31000000 kB\n")).toBe(null);
  });

  it("parseSwap: computes used bytes", () => {
    expect(parseSwap("SwapTotal:       8388604 kB\nSwapFree:        4194304 kB\n")).toEqual({
      total: 8388604 * 1024,
      used: (8388604 - 4194304) * 1024,
    });
  });
  it("parseSwap: no swap configured → total 0", () => {
    expect(parseSwap("SwapTotal:       0 kB\nSwapFree:        0 kB")).toEqual({
      total: 0,
      used: 0,
    });
  });
  it("parseSwap: missing fields → null", () => {
    expect(parseSwap("MemTotal:  123 kB")).toBe(null);
  });
});

describe("host_capacity probe (via injected readHostResources)", () => {
  it("unbounded facts → warning, degrades overall", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      // system-scoped ⇒ doc-link only (no fixActionKey), so the existing warning/unbounded/pure
      // assertions are unchanged by the #1839 fix.
      readHostResources: async () => ({
        unit: "shepherd.service",
        userScope: false,
        limited: false,
        herdrLimited: null,
        swap: { total: 8_000_000_000, used: 100_000_000 },
        pressure: { memory: 0, io: 0 },
        memTotal: null,
        cpuCount: 8,
      }),
    });
    const snap = await svc.check(1000);
    const c = byId(snap.checks, "host_capacity");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_host_capacity_unbounded");
    assertPure(c);
    expect(snap.overall).toBe("warning");
  });

  it("a rejecting host read falls back to optional/uninspectable (never reddens overall)", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readHostResources: async () => {
        throw new Error("boom");
      },
    });
    const snap = await svc.check(1000);
    const c = byId(snap.checks, "host_capacity");
    expect(c.state).toBe("optional");
    expect(c.hintKey).toBe("diagnostics_hint_host_capacity_uninspectable");
    assertPure(c);
    expect(snap.overall).toBe("ok"); // optional ranks 0, everything else healthy
  });
});

describe("classifyHerdrFleet", () => {
  it("a live orphan → warning (leftover)", () => {
    const c = classifyHerdrFleet({ orphanLive: 1, orphanHusk: 0 });
    expect(c).toEqual({
      id: "herdr_health",
      state: "warning",
      hintKey: "diagnostics_hint_herdr_health_leftover",
    });
    assertPure(c);
  });

  it("shell-only husks alone → ok (does NOT over-fire)", () => {
    const c = classifyHerdrFleet({ orphanLive: 0, orphanHusk: 3 });
    expect(c).toEqual({
      id: "herdr_health",
      state: "ok",
      hintKey: "diagnostics_hint_herdr_health_ok",
    });
    assertPure(c);
  });

  it("a clean fleet → ok", () => {
    const c = classifyHerdrFleet({ orphanLive: 0, orphanHusk: 0 });
    expect(c.state).toBe("ok");
    expect(c.hintKey).toBe("diagnostics_hint_herdr_health_ok");
  });
});

describe("herdr_health probe (via injected readHerdrFleet)", () => {
  it("a live orphan → warning, degrades overall", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readHerdrFleet: async () => ({ orphanLive: 2, orphanHusk: 0 }),
    });
    const snap = await svc.check(1000);
    const c = byId(snap.checks, "herdr_health");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_herdr_health_leftover");
    assertPure(c);
    expect(snap.overall).toBe("warning");
  });

  it("a rejecting fleet read (herdr unreachable / unwired) → optional/uninspectable, never reddens overall", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readHerdrFleet: async () => {
        throw new Error("boom");
      },
    });
    const snap = await svc.check(1000);
    const c = byId(snap.checks, "herdr_health");
    expect(c.state).toBe("optional");
    expect(c.hintKey).toBe("diagnostics_hint_herdr_health_uninspectable");
    assertPure(c);
    expect(snap.overall).toBe("ok"); // optional ranks 0, everything else healthy
  });

  it("without an injected readHerdrFleet the fail-safe reject lands on optional/uninspectable", async () => {
    // No functional ctor default: an unwired service must NOT report a false ok/warning.
    const deps = healthyDeps();
    delete deps.readHerdrFleet;
    const svc = new DiagnosticsService(deps);
    const c = byId((await svc.check(1000)).checks, "herdr_health");
    expect(c.state).toBe("optional");
    expect(c.hintKey).toBe("diagnostics_hint_herdr_health_uninspectable");
  });
});

describe("defaultReadHerdrFleet (session ↔ fleet join)", () => {
  // Minimal HerdrAgent builder — only the fields the reconciliation reads matter. NOTE: no
  // `name`, matching herdr 0.7.5, which omits the field entirely (#2029). Anything that needs a
  // label reads it off the TAB (see `fakeHerdr`'s `tabLabels`).
  function agent(over: Partial<HerdrAgent>): HerdrAgent {
    return {
      agent: "claude",
      agentStatus: "idle",
      cwd: "/w",
      paneId: "w1:t1",
      tabId: "t1",
      terminalId: "term-1",
      workspaceId: "w1",
      ...over,
    };
  }
  // Structural session subset matchAgents needs.
  function session(over: {
    id: string;
    herdrAgentId: string;
    worktreePath?: string;
    name?: string;
  }) {
    return { worktreePath: "/w", name: "task-07", ...over };
  }
  function fakeStore(sessions: ReturnType<typeof session>[]) {
    return { list: () => sessions } as unknown as Parameters<typeof defaultReadHerdrFleet>[0];
  }
  function fakeHerdr(
    agents: HerdrAgent[],
    procs: Record<string, string[]>,
    opts: { tabLabels?: Record<string, string>; tabsThrow?: boolean } = {},
  ): Parameters<typeof defaultReadHerdrFleet>[1] {
    return {
      listAsync: async () => agents,
      tabsAsync: async () => {
        if (opts.tabsThrow) throw new Error("tab list unavailable");
        return [...new Set(agents.map((a) => a.tabId))].map((tabId) => ({
          tabId,
          label: opts.tabLabels?.[tabId] ?? "some-session",
          agentStatus: "unknown" as const,
          workspaceId: "w1",
        }));
      },
      paneForegroundProcs: async (paneId: string) => {
        if (!(paneId in procs)) throw new Error(`no procs for ${paneId}`);
        return procs[paneId]!;
      },
    };
  }

  it("counts an unclaimed non-helper pane with a live proc as orphanLive", async () => {
    const facts = await defaultReadHerdrFleet(
      fakeStore([]), // no sessions → the agent is unclaimed
      fakeHerdr([agent({ terminalId: "term-1", paneId: "p1" })], {
        p1: ["node", "claude"], // a live non-shell proc
      }),
    );
    expect(facts).toEqual({ orphanLive: 1, orphanHusk: 0 });
  });

  it("a claimed pane (adopted by an active session) is never counted", async () => {
    const facts = await defaultReadHerdrFleet(
      fakeStore([session({ id: "s1", herdrAgentId: "term-1" })]),
      fakeHerdr([agent({ terminalId: "term-1", paneId: "p1" })], { p1: ["node"] }),
    );
    expect(facts).toEqual({ orphanLive: 0, orphanHusk: 0 });
  });

  it("the Operator Assistant's pane is owned, never an orphan — even as a bare shell", async () => {
    // It is an active session row, so the join claims it like any task; herd-facing reads skip it,
    // but this one must not, or its pane would read as a leak (#1446).
    const assistant = {
      ...session({ id: "oa", herdrAgentId: "term-oa", worktreePath: "/assistant" }),
      name: "operator-assistant",
      operatorAssistant: true,
    };
    const facts = await defaultReadHerdrFleet(
      fakeStore([assistant]),
      fakeHerdr([agent({ terminalId: "term-oa", paneId: "poa", cwd: "/assistant" })], {
        poa: ["zsh"],
      }),
    );
    expect(facts).toEqual({ orphanLive: 0, orphanHusk: 0 });
  });

  it("a Shepherd helper agent is excluded even with a live proc — identified by its TAB label", async () => {
    // #2029: the skip used to read `agent.name`, which herdr 0.7.5 never sends, so every live
    // helper was counted as a fleet orphan. The agent built here HAS no name, as on 0.7.5.
    const facts = await defaultReadHerdrFleet(
      fakeStore([]),
      fakeHerdr(
        [agent({ terminalId: "term-h", paneId: "ph", tabId: "th" })],
        { ph: ["node", "claude"] },
        { tabLabels: { th: "review TASK-07" } },
      ),
    );
    expect(facts).toEqual({ orphanLive: 0, orphanHusk: 0 });
  });

  it("an unreadable tab list degrades to no helper skip rather than failing the probe", async () => {
    const facts = await defaultReadHerdrFleet(
      fakeStore([]),
      fakeHerdr(
        [agent({ terminalId: "term-h", paneId: "ph", tabId: "th" })],
        { ph: ["node", "claude"] },
        { tabLabels: { th: "review TASK-07" }, tabsThrow: true },
      ),
    );
    expect(facts).toEqual({ orphanLive: 1, orphanHusk: 0 });
  });

  it("a shell-only orphan pane counts as orphanHusk, not orphanLive", async () => {
    const facts = await defaultReadHerdrFleet(
      fakeStore([]),
      fakeHerdr([agent({ terminalId: "term-1", paneId: "p1" })], { p1: ["zsh"] }),
    );
    expect(facts).toEqual({ orphanLive: 0, orphanHusk: 1 });
  });

  it("fail-closed: a throwing or empty proc read is never counted", async () => {
    const facts = await defaultReadHerdrFleet(
      fakeStore([]),
      fakeHerdr(
        [
          agent({ terminalId: "term-empty", paneId: "pe" }),
          agent({ terminalId: "term-throw", paneId: "pt" }),
        ],
        { pe: [] /* pt throws (absent) */ },
      ),
    );
    expect(facts).toEqual({ orphanLive: 0, orphanHusk: 0 });
  });

  it("propagates a herdr-unreachable listAsync rejection (→ probe onTimeout)", async () => {
    const herdr = {
      listAsync: async () => {
        throw new Error("ECONNREFUSED");
      },
      tabsAsync: async () => [],
      paneForegroundProcs: async () => [],
    } as Parameters<typeof defaultReadHerdrFleet>[1];
    await expect(defaultReadHerdrFleet(fakeStore([]), herdr)).rejects.toThrow("ECONNREFUSED");
  });
});

describe("codex_model_auth advisory", () => {
  // Save/restore the live role config the check enumerates (see hold-gate/drain test precedent).
  function withRecap(
    cli: typeof config.recapCli,
    model: typeof config.recapModel,
    fn: () => Promise<void>,
  ): Promise<void> {
    const savedCli = config.recapCli;
    const savedModel = config.recapModel;
    config.recapCli = cli;
    config.recapModel = model;
    return fn().finally(() => {
      config.recapCli = savedCli;
      config.recapModel = savedModel;
    });
  }

  it("warns when a blocklisted codex model is configured under chatgpt auth", async () => {
    await withRecap("codex", "gpt-5.3-codex", async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        readCodexAuthMode: () => "chatgpt",
      });
      const c = byId((await svc.check(0)).checks, "codex_model_auth");
      expect(c.state).toBe("warning");
      expect(c.hintKey).toBe("diagnostics_hint_codex_model_chatgpt_incompatible");
      assertPure(c);
    });
  });

  it("checks the provider-specific global Codex default", async () => {
    const savedProvider = config.defaultAgentProvider;
    const savedClaudeModel = config.defaultModel;
    const savedCodexModel = config.defaultCodexModel;
    config.defaultAgentProvider = "codex";
    config.defaultModel = "sonnet";
    config.defaultCodexModel = "gpt-5.3-codex";
    try {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        readCodexAuthMode: () => "chatgpt",
      });
      const c = byId((await svc.check(0)).checks, "codex_model_auth");
      expect(c.state).toBe("warning");
    } finally {
      config.defaultAgentProvider = savedProvider;
      config.defaultModel = savedClaudeModel;
      config.defaultCodexModel = savedCodexModel;
    }
  });

  it("does NOT warn under apikey auth (the model is supported there)", async () => {
    await withRecap("codex", "gpt-5.3-codex", async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        readCodexAuthMode: () => "apikey",
      });
      const checks = (await svc.check(0)).checks;
      expect(checks.find((c) => c.id === "codex_model_auth")).toBeUndefined();
    });
  });

  it("does NOT warn for a compatible codex model under chatgpt auth", async () => {
    await withRecap("codex", "gpt-5.5", async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        readCodexAuthMode: () => "chatgpt",
      });
      const checks = (await svc.check(0)).checks;
      expect(checks.find((c) => c.id === "codex_model_auth")).toBeUndefined();
    });
  });

  it("warns for a blocklisted per-repo or epic Codex model under chatgpt auth", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readCodexAuthMode: () => "chatgpt",
      configuredCodexModels: () => ["gpt-5.3-codex"],
    });
    const c = byId((await svc.check(0)).checks, "codex_model_auth");
    expect(c.state).toBe("warning");
    expect(c.hintKey).toBe("diagnostics_hint_codex_model_chatgpt_incompatible");
  });

  it("does NOT warn for configured Codex models under apikey auth", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readCodexAuthMode: () => "apikey",
      configuredCodexModels: () => ["gpt-5.3-codex"],
    });
    const checks = (await svc.check(0)).checks;
    expect(checks.find((c) => c.id === "codex_model_auth")).toBeUndefined();
  });
});

// ── tmp_inodes check (#1862) ────────────────────────────────────────────────────
describe("classifyTmpInodes", () => {
  // Bands are PASSED, never read from env here — that is the whole point of the parameterisation:
  // the row must warn at exactly the point `SHEPHERD_TMP_INODE_PCT` makes the sweeper act.
  const bands = { warnPct: 80, errorPct: 95, warnEntries: 1000, errorEntries: 10000 };
  const facts = (usePct: number, warnPct = 80, errorPct = 95) => ({
    ...bands,
    signal: { kind: "inode-pct" as const, usePct },
    warnPct,
    errorPct,
  });
  /** The entry-count signal, used where a filesystem allocates inodes dynamically (#1862). */
  const entryFacts = (entries: number, warnEntries = 1000, errorEntries = 10000) => ({
    ...bands,
    signal: { kind: "entry-count" as const, entries, limit: warnEntries, atCap: false },
    warnEntries,
    errorEntries,
  });
  const unreadable = { ...bands, signal: { kind: "uninspectable" as const, why: "root-missing" } };

  it("below the warning band → ok", () => {
    const c = classifyTmpInodes(facts(46));
    expect(c).toEqual({ id: "tmp_inodes", state: "ok", hintKey: "diagnostics_hint_tmp_inodes_ok" });
  });

  it("at/over the warning band → warning, with the forced-sweep fix offered", () => {
    for (const pct of [80, 94.9]) {
      const c = classifyTmpInodes(facts(pct));
      expect(c.state).toBe("warning");
      expect(c.fixActionKey).toBe("diagnostics_fix_action_tmp_inodes");
    }
  });

  it("at/over the error band → error, still offering the fix", () => {
    for (const pct of [95, 100]) {
      const c = classifyTmpInodes(facts(pct));
      expect(c.state).toBe("error");
      expect(c.fixActionKey).toBe("diagnostics_fix_action_tmp_inodes");
    }
  });

  it("a raised SHEPHERD_TMP_INODE_PCT moves the warning boundary", () => {
    // 85% is a warning at the default band but deliberately ignored by an operator who raised the
    // sweep threshold to 90 — the row must not warn about a state the sweeper won't act on.
    expect(classifyTmpInodes(facts(85, 80)).state).toBe("warning");
    expect(classifyTmpInodes(facts(85, 90)).state).toBe("ok");
    expect(classifyTmpInodes(facts(92, 90)).state).toBe("warning");
  });

  it("an unmeasurable root → optional/uninspectable, never a pip degrade and never a fix", () => {
    // statfs absent (non-Linux), an absent root, or an unreadable directory: nothing to report.
    // A btrfs tmp reporting `files: 0` is NOT this case any more — it yields an entry count.
    const c = classifyTmpInodes(unreadable);
    expect(c).toEqual({
      id: "tmp_inodes",
      state: "optional",
      hintKey: "diagnostics_hint_tmp_inodes_uninspectable",
    });
    expect(c.fixActionKey).toBeUndefined();
  });

  // #1862: on btrfs/XFS/ZFS there is no inode ceiling, so the row bands an accumulated ENTRY
  // COUNT instead — and says so in its own copy, since "plenty of inodes free" is not a true
  // statement about a filesystem that has no inode table to be free of.
  it("entry-count signal bands on the entry limit, with its own hint copy", () => {
    expect(classifyTmpInodes(entryFacts(12))).toEqual({
      id: "tmp_inodes",
      state: "ok",
      hintKey: "diagnostics_hint_tmp_entries_ok",
    });

    const warn = classifyTmpInodes(entryFacts(1000));
    expect(warn.state).toBe("warning");
    expect(warn.hintKey).toBe("diagnostics_hint_tmp_entries_high");
    expect(warn.fixActionKey).toBe("diagnostics_fix_action_tmp_inodes");

    const err = classifyTmpInodes(entryFacts(24158));
    expect(err.state).toBe("error");
    expect(err.hintKey).toBe("diagnostics_hint_tmp_entries_critical");
    expect(err.fixActionKey).toBe("diagnostics_fix_action_tmp_inodes");
  });

  it("a raised SHEPHERD_TMP_ENTRY_LIMIT moves the entry-count warning boundary", () => {
    expect(classifyTmpInodes(entryFacts(1500, 1000)).state).toBe("warning");
    expect(classifyTmpInodes(entryFacts(1500, 2000, 20000)).state).toBe("ok");
  });

  it("the two signals never borrow each other's bands", () => {
    // 90 entries is healthy; 90% inode use is a warning. Same number, opposite verdicts — a
    // regression here would mean one signal is being classified against the other's thresholds.
    expect(classifyTmpInodes(entryFacts(90)).state).toBe("ok");
    expect(classifyTmpInodes(facts(90)).state).toBe("warning");
  });
});

describe("tmp_inodes probe + fix dispatch", () => {
  it("surfaces the row from injected facts", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readTmpInodes: async () => ({
        signal: { kind: "inode-pct" as const, usePct: 99 },
        warnPct: 80,
        errorPct: 95,
        warnEntries: 1000,
        errorEntries: 10000,
      }),
    });
    const checks = (await svc.check(0)).checks;
    expect(checks.find((c) => c.id === "tmp_inodes")?.state).toBe("error");
  });

  it("an unreadable temp filesystem resolves to optional, never a false ok", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readTmpInodes: async () => {
        throw new Error("statfs blew up");
      },
    });
    const checks = (await svc.check(0)).checks;
    expect(checks.find((c) => c.id === "tmp_inodes")).toEqual({
      id: "tmp_inodes",
      state: "optional",
      hintKey: "diagnostics_hint_tmp_inodes_uninspectable",
    });
  });

  it("fix() dispatches the forced sweep", async () => {
    let swept = 0;
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      readTmpInodes: async () => ({
        signal: { kind: "inode-pct" as const, usePct: 99 },
        warnPct: 80,
        errorPct: 95,
        warnEntries: 1000,
        errorEntries: 10000,
      }),
      runTmpSweep: async () => {
        swept += 1;
      },
    });
    await svc.check(0);
    await svc.fix("tmp_inodes", 1);
    expect(swept).toBe(1);
  });

  it("warning on stale agent-tmp leftovers → Fix → ok (#2582)", async () => {
    // Real reader + real forced sweep over throwaway roots: the row must warn only on what the Fix
    // can remove, so one Fix clears it. statfs is pinned to "no inode ceiling" (btrfs) so the
    // entry-count signal is exercised regardless of the test host's filesystem.
    const keys = ["SHEPHERD_AGENT_TMPDIR", "SHEPHERD_TMP_SWEEP_DIR", "TMPDIR"] as const;
    const saved = keys.map((k) => process.env[k]);
    const made = keys.map(() => mkdtempSync(join(tmpdir(), "diag-2582-")));
    keys.forEach((k, i) => (process.env[k] = made[i]));
    const agentRoot = made[0] as string;
    try {
      const old = new Date(Date.now() - 30 * 24 * 3600_000);
      const { warnEntries } = tmpEntryBands();
      for (let i = 0; i < warnEntries + 5; i++) {
        const d = join(agentRoot, `shep-plugins-${i}`);
        mkdirSync(d);
        utimesSync(d, old, old);
      }
      const noCeiling = { statfs: async () => ({ files: 0, ffree: 0 }) } as never;
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        readTmpInodes: async () => ({
          signal: await readTmpPressureSignal({ roots: [agentRoot], ops: noCeiling }),
          ...tmpInodeBands(),
          ...tmpEntryBands(),
        }),
        runTmpSweep: async () => {
          await sweepClaudeTmp({ thresholdPct: 0, fsOps: fsp, log: () => {} });
        },
      });
      const before = await svc.check(0);
      expect(before.checks.find((c) => c.id === "tmp_inodes")?.state).toBe("warning");
      const after = await svc.fix("tmp_inodes", 1);
      expect(after.checks.find((c) => c.id === "tmp_inodes")?.state).toBe("ok");
    } finally {
      keys.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
      for (const d of made) rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("classifyPreviewProbes (#1912)", () => {
  it("ok only when the probe is ok AND the live cell is fresh", () => {
    expect(classifyPreviewProbes("ok", "fresh")).toEqual({
      id: "preview_probes",
      state: "ok",
      hintKey: "diagnostics_hint_preview_probes_ok",
    });
  });

  it("probe failure warns (unavailable) and takes precedence over a stale cell", () => {
    expect(classifyPreviewProbes("unavailable", "stale")).toEqual({
      id: "preview_probes",
      state: "warning",
      hintKey: "diagnostics_hint_preview_probes_unavailable",
    });
  });

  it("probe ok but a frozen cell (none/stale) warns stale — the 5s-vs-3s gap case", () => {
    for (const cell of ["none", "stale"] as const) {
      expect(classifyPreviewProbes("ok", cell)).toEqual({
        id: "preview_probes",
        state: "warning",
        hintKey: "diagnostics_hint_preview_probes_stale",
      });
    }
  });

  it("an UNDRIVEN cell is optional, not warning — an idle host must not pin the pip yellow", () => {
    // The poller only refreshes while some session has a worktree, so on an idle
    // host (including a healthy brand-new install) the cell ages out BY DESIGN.
    // `optional` ranks 0 in STATE_RANK, so overall stays ok.
    for (const cell of ["none", "stale"] as const) {
      expect(classifyPreviewProbes("ok", cell, false)).toEqual({
        id: "preview_probes",
        state: "optional",
        hintKey: "diagnostics_hint_preview_probes_idle",
      });
    }
  });

  it("a probe failure still warns even when undriven — a broken lsof is a real fault", () => {
    expect(classifyPreviewProbes("unavailable", "none", false).state).toBe("warning");
  });

  it("an idle host keeps the overall snapshot ok (no permanent yellow pip)", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runPreviewProbe: async () => "ok",
      probeHealth: () => ({ state: "stale", driven: false }),
    });
    const snap = await svc.check(0);
    const row = snap.checks.find((c) => c.id === "preview_probes");
    expect(row?.state).toBe("optional");
    expect(snap.overall).toBe("ok");
  });

  it("an unsupported platform warns unsupported", () => {
    expect(classifyPreviewProbes("unsupported", "none")).toEqual({
      id: "preview_probes",
      state: "warning",
      hintKey: "diagnostics_hint_preview_probes_unsupported",
    });
  });

  it("the probe reads the LIVE cell health, not a fresh backend (frozen-cell detection)", async () => {
    // Probe reports ok (its own spawn succeeds within the 5s budget), but the live
    // cell is frozen by 3s refresh timeouts → the check must still warn.
    // `healthyDeps()` like every sibling: without it the untouched deps fall through to their REAL
    // probes (gh auth, herdr liveness, tailscale serve, bwrap membrane), which on a host lacking
    // those binaries burn retries and blow the 5s per-test budget. Only the preview rows matter here.
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      runPreviewProbe: async () => "ok",
      probeHealth: () => ({ state: "stale", driven: true }),
    });
    const snap = await svc.check(0);
    const row = snap.checks.find((c) => c.id === "preview_probes");
    expect(row?.state).toBe("warning");
    expect(row?.hintKey).toBe("diagnostics_hint_preview_probes_stale");
  });
});

describe("claude_model_cli advisory", () => {
  // Save/restore the live role config the check enumerates, as the codex advisory above does.
  function withCritic(
    cli: typeof config.criticCli,
    model: typeof config.criticModel,
    fn: () => Promise<void>,
  ): Promise<void> {
    const savedCli = config.criticCli;
    const savedModel = config.criticModel;
    config.criticCli = cli;
    config.criticModel = model;
    return fn().finally(() => {
      config.criticCli = savedCli;
      config.criticModel = savedModel;
    });
  }

  /** HEALTHY_VERSIONS pins claude at 1.2.3 — below every floor — so the default deps model a
   *  too-old CLI. Pass a version to model a host that is new enough. */
  const withClaudeVersion = (version: string): Partial<DiagnosticsDeps> => ({
    runVersion: versionRunner({ ...HEALTHY_VERSIONS, claude: `${version} (Claude Code)` }),
  });

  it("warns when a configured role model needs a newer Claude Code, naming both versions", async () => {
    await withCritic("claude", "claude-opus-5-5", async () => {
      const svc = new DiagnosticsService(healthyDeps());
      const c = byId((await svc.check(0)).checks, "claude_model_cli");
      expect(c.state).toBe("warning");
      expect(c.hintKey).toBe("diagnostics_hint_claude_model_cli_outdated");
      expect(c.hintParams).toEqual({
        model: "claude-opus-5-5",
        required: "2.1.280",
        running: "1.2.3",
      });
      // Guidance-only: the operator updates their own CLI, so no Fix button either way.
      expect(c.remediation).toBeUndefined();
      expect(c.fixActionKey).toBeUndefined();
      assertPure(c);
    });
  });

  it("does NOT warn once the installed CLI reaches the floor", async () => {
    await withCritic("claude", "claude-opus-5-5", async () => {
      const svc = new DiagnosticsService({ ...healthyDeps(), ...withClaudeVersion("2.1.280") });
      const checks = (await svc.check(0)).checks;
      expect(checks.find((c) => c.id === "claude_model_cli")).toBeUndefined();
    });
  });

  it("does NOT warn when no model with a floor is configured", async () => {
    await withCritic("claude", "claude-opus-5", async () => {
      const svc = new DiagnosticsService(healthyDeps());
      const checks = (await svc.check(0)).checks;
      expect(checks.find((c) => c.id === "claude_model_cli")).toBeUndefined();
    });
  });

  it("covers the [1m] variant, which shares its base model's floor", async () => {
    await withCritic("claude", "claude-opus-5-5[1m]", async () => {
      const svc = new DiagnosticsService(healthyDeps());
      const c = byId((await svc.check(0)).checks, "claude_model_cli");
      expect(c.state).toBe("warning");
      expect(c.hintParams?.model).toBe("claude-opus-5-5[1m]");
    });
  });

  it("checks the global Claude default too", async () => {
    const savedProvider = config.defaultAgentProvider;
    const savedModel = config.defaultModel;
    config.defaultAgentProvider = "claude";
    config.defaultModel = "claude-opus-5-5";
    try {
      const svc = new DiagnosticsService(healthyDeps());
      expect(byId((await svc.check(0)).checks, "claude_model_cli").state).toBe("warning");
    } finally {
      config.defaultAgentProvider = savedProvider;
      config.defaultModel = savedModel;
    }
  });

  it("warns for a per-repo or epic Claude model", async () => {
    const svc = new DiagnosticsService({
      ...healthyDeps(),
      configuredClaudeModels: () => ["claude-opus-5-5"],
    });
    const c = byId((await svc.check(0)).checks, "claude_model_cli");
    expect(c.state).toBe("warning");
    expect(c.hintParams?.model).toBe("claude-opus-5-5");
  });

  it("stays SILENT when the installed version cannot be read — never a guess", async () => {
    await withCritic("claude", "claude-opus-5-5", async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runVersion: versionRunner({ ...HEALTHY_VERSIONS, claude: "Claude Code (dev build)" }),
      });
      const checks = (await svc.check(0)).checks;
      expect(checks.find((c) => c.id === "claude_model_cli")).toBeUndefined();
    });
  });

  it("stays silent when claude is absent — the `claude` row already says so", async () => {
    await withCritic("claude", "claude-opus-5-5", async () => {
      const svc = new DiagnosticsService({
        ...healthyDeps(),
        runVersion: versionRunner({ ...HEALTHY_VERSIONS, claude: new Error("ENOENT") }),
      });
      const checks = (await svc.check(0)).checks;
      expect(checks.find((c) => c.id === "claude_model_cli")).toBeUndefined();
    });
  });
});

// ── accepted checks (#4313) ─────────────────────────────────────────────────────
describe("diagnostics acceptance", () => {
  const warn: DiagnosticCheck = { id: "a", state: "warning", hintKey: "hint_a" };
  const err: DiagnosticCheck = { id: "b", state: "error", hintKey: "hint_b" };
  const ok: DiagnosticCheck = { id: "c", state: "ok", hintKey: "hint_c" };
  const opt: DiagnosticCheck = { id: "d", state: "optional", hintKey: "hint_d" };

  it("applyAcceptance marks matching non-ok checks and drops them from overall", () => {
    const r = applyAcceptance([warn, err, ok], { b: "hint_b" });
    expect(r.overall).toBe("warning");
    expect(byId(r.checks, "b")).toEqual({ ...err, accepted: true });
    expect("accepted" in byId(r.checks, "a")).toBe(false);
    expect(err).not.toHaveProperty("accepted"); // input untouched
    expect(applyAcceptance([warn, err], { a: "hint_a", b: "hint_b" }).overall).toBe("ok");
  });

  it("applyAcceptance ignores a different hintKey and ok/optional states", () => {
    const r = applyAcceptance([err, ok, opt], { b: "other", c: "hint_c", d: "hint_d" });
    expect(r.overall).toBe("error");
    expect(r.checks.some((c) => c.accepted)).toBe(false);
    // a stale flag on the input never survives re-derivation
    expect(applyAcceptance([{ ...warn, accepted: true }], {}).checks[0]).toEqual(warn);
  });

  it("parseAcceptedChecks keeps string entries and tolerates garbage", () => {
    expect(parseAcceptedChecks(null)).toEqual({});
    expect(parseAcceptedChecks("{oops")).toEqual({});
    expect(parseAcceptedChecks("[1]")).toEqual({});
    expect(parseAcceptedChecks('{"a":"h","b":3}')).toEqual({ a: "h" });
  });

  it("pruneAccepted drops only ids that probed ok; identity when unchanged", () => {
    const acc: AcceptedChecks = { a: "hint_a", c: "hint_c", d: "hint_d", gone: "x" };
    expect(pruneAccepted([warn, ok, opt], acc)).toEqual({ a: "hint_a", d: "hint_d", gone: "x" });
    const unchanged: AcceptedChecks = { a: "hint_a" };
    expect(pruneAccepted([warn, ok], unchanged)).toBe(unchanged);
  });

  function egressDeps(blocking: boolean, store: { v: AcceptedChecks; writes: number }) {
    let egressOk = false;
    const deps: DiagnosticsDeps = {
      ...healthyDeps(),
      readSandboxEgress: async () => ({
        sandboxBackend: "bwrap" as const,
        egress: egressOk
          ? { backend: "slirp4netns" as const, missingTools: [] }
          : { backend: null, missingTools: ["slirp4netns"] },
        autonomousRepos: blocking ? ["repo"] : [],
      }),
      readAccepted: () => store.v,
      writeAccepted: (a) => {
        store.v = a;
        store.writes++;
      },
    };
    return { deps, fix: () => (egressOk = true) };
  }

  it("accept hides a warning from overall without changing its state; unaccept restores it", async () => {
    const store = { v: {} as AcceptedChecks, writes: 0 };
    const svc = new DiagnosticsService(egressDeps(false, store).deps);
    expect((await svc.check(1000)).overall).toBe("warning");
    const snap = await svc.accept("sandbox_egress", 1000);
    const row = byId(snap.checks, "sandbox_egress");
    expect(row.state).toBe("warning");
    expect(row.accepted).toBe(true);
    assertPure(row);
    expect(snap.overall).toBe("ok");
    expect(store.v).toEqual({ sandbox_egress: "diagnostics_hint_sandbox_egress_missing" });
    // persists across a fresh probe and the TTL cache
    expect((await svc.check(2000)).overall).toBe("ok");
    expect((await svc.current(2000)).overall).toBe("ok");
    const back = await svc.unaccept("sandbox_egress", 2000);
    expect(back.overall).toBe("warning");
    expect(byId(back.checks, "sandbox_egress").accepted).toBeUndefined();
    expect(store.v).toEqual({});
  });

  it("a changed hintKey resurfaces the check", async () => {
    const store = { v: { sandbox_egress: "diagnostics_hint_sandbox_egress_missing" }, writes: 0 };
    const svc = new DiagnosticsService(egressDeps(true, store).deps);
    const snap = await svc.check(1000);
    expect(byId(snap.checks, "sandbox_egress").state).toBe("error");
    expect(byId(snap.checks, "sandbox_egress").accepted).toBeUndefined();
    expect(snap.overall).toBe("error");
    expect(store.writes).toBe(0); // non-matching record is kept, not pruned
  });

  it("an accepted error can be accepted and auto-clears once the check is ok", async () => {
    const store = { v: {} as AcceptedChecks, writes: 0 };
    const { deps, fix } = egressDeps(true, store);
    const svc = new DiagnosticsService(deps);
    await svc.check(1000);
    expect((await svc.accept("sandbox_egress", 1000)).overall).toBe("ok");
    fix();
    const snap = await svc.check(2000);
    expect(byId(snap.checks, "sandbox_egress").state).toBe("ok");
    expect(store.v).toEqual({});
  });

  it("accept refuses unknown ids and ok checks", async () => {
    const svc = new DiagnosticsService(healthyDeps());
    await svc.check(1000);
    const reason = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: unknown) => (e instanceof DiagnosticsAcceptError ? e.reason : "other"),
      );
    expect(await reason(svc.accept("nope", 1000))).toBe("unknown");
    expect(await reason(svc.accept("bun", 1000))).toBe("not-acceptable");
    // unaccept is idempotent for an id that was never accepted
    expect((await svc.unaccept("bun", 1000)).overall).toBe("ok");
  });
});
