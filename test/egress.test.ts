import { test, expect, describe, beforeEach } from "bun:test";
import { FAKE_SECRET } from "./forge/fake-entire";
import {
  ANTHROPIC_EGRESS_HOSTS,
  CLAUDE_ARTIFACT_EGRESS_HOSTS,
  CLAUDEAI_CONNECTOR_EGRESS_HOST,
  GITHUB_EGRESS_HOSTS,
  buildEgressAllowlist,
  connectorEgressHosts,
  normalizeEgressEntry,
  egressEntryCovered,
  urlEgressEntry,
  hostMatchesAllowlist,
  buildEgressConfig,
  egressMembraneOverrideFlags,
  detectEgressBackend,
  resetEgressBackendCache,
  detectEgressHostLoopback,
  resetEgressHostLoopbackCache,
  SLIRP_HOST_GATEWAY,
  DNSMASQ_QUERY_PORT_MAX,
  DNSMASQ_QUERY_PORT_MIN,
  egressRunnerPath,
  egressTmpDir,
  writeEgressConfigFiles,
  wrapEgress,
  removeEgressTmp,
  sweepEgressTmp,
  type EgressConfig,
  type EgressBackendProbeDeps,
  refreshEgressBackend,
  type EgressRefreshDeps,
  type EgressCapturedRun,
} from "../src/egress";
import type { ForgeMap } from "../src/forge/types";
import { buildMembraneFlags } from "../src/sandbox";
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ── helpers ──────────────────────────────────────────────────────────────────

// Use the exported constant — a local copy would drift silently.
const GITHUB_HOSTS = GITHUB_EGRESS_HOSTS;

// ── connectorEgressHosts ─────────────────────────────────────────────────────

describe("connectorEgressHosts", () => {
  test("adds the connector proxy only for an opted-in Claude task spawn", () => {
    expect(connectorEgressHosts(true, { agentProvider: "claude" })).toEqual([
      CLAUDEAI_CONNECTOR_EGRESS_HOST,
    ]);
    expect(connectorEgressHosts(true, {})).toEqual(["mcp-proxy.anthropic.com"]);
    expect(connectorEgressHosts(false, { agentProvider: "claude" })).toEqual([]);
    expect(connectorEgressHosts(true, { agentProvider: "codex" })).toEqual([]);
    expect(
      connectorEgressHosts(true, { agentProvider: "claude", operatorAssistant: true }),
    ).toEqual([]);
  });

  test("the base set does not carry the connector proxy on its own", () => {
    expect(ANTHROPIC_EGRESS_HOSTS).not.toContain(CLAUDEAI_CONNECTOR_EGRESS_HOST);
  });
});

// ── ANTHROPIC_EGRESS_HOSTS ───────────────────────────────────────────────────

describe("ANTHROPIC_EGRESS_HOSTS", () => {
  test("includes api.anthropic.com", () => {
    expect(ANTHROPIC_EGRESS_HOSTS).toContain("api.anthropic.com");
  });

  test("includes statsig.anthropic.com", () => {
    expect(ANTHROPIC_EGRESS_HOSTS).toContain("statsig.anthropic.com");
  });

  test("is non-empty and read-only array", () => {
    expect(ANTHROPIC_EGRESS_HOSTS.length).toBeGreaterThan(0);
  });
});

// ── buildEgressAllowlist ─────────────────────────────────────────────────────

describe("buildEgressAllowlist", () => {
  test("Anthropic base always present", () => {
    const list = buildEgressAllowlist({ forges: {} });
    for (const h of ANTHROPIC_EGRESS_HOSTS) {
      expect(list).toContain(h);
    }
  });

  test("Claude artifact hosts always present, outside the Anthropic probe set", () => {
    expect(CLAUDE_ARTIFACT_EGRESS_HOSTS).toEqual(["*.claudeusercontent.com"]);
    expect(ANTHROPIC_EGRESS_HOSTS).not.toContain("*.claudeusercontent.com");
    const forges: ForgeMap = { "gitea.corp": { type: "gitea", token: "t" } };
    for (const list of [buildEgressAllowlist({ forges: {} }), buildEgressAllowlist({ forges })]) {
      expect(list).toContain("*.claudeusercontent.com");
      expect(
        hostMatchesAllowlist(
          "e55142d2-ecc8-46ff-9160-19b542892403.frame.claudeusercontent.com",
          list,
        ),
      ).toBe(true);
      expect(hostMatchesAllowlist("bridge.claudeusercontent.com", list)).toBe(true);
      expect(hostMatchesAllowlist("claudeusercontent.com", list)).toBe(false);
      expect(hostMatchesAllowlist("evilclaudeusercontent.com", list)).toBe(false);
    }
  });

  test("empty forges => GitHub default set included", () => {
    const list = buildEgressAllowlist({ forges: {} });
    for (const h of GITHUB_HOSTS) {
      expect(list).toContain(h);
    }
  });

  test("github-type forge adds the well-known set + the map key", () => {
    const forges: ForgeMap = {
      "github.com": { type: "github" },
    };
    const list = buildEgressAllowlist({ forges });
    expect(list).toContain("github.com");
    for (const h of GITHUB_HOSTS) {
      expect(list).toContain(h);
    }
  });

  test("github.com with type OMITTED still adds the well-known set (matches kindFor)", () => {
    // A valid forges.json like {"github.com":{"token":"…"}} resolves to github via kindFor
    // even without an explicit type — the allowlist must include the REST/clone/upload hosts
    // so `gh pr create` and clones work under the firewall.
    const forges: ForgeMap = {
      "github.com": { token: "ghp_x" },
    };
    const list = buildEgressAllowlist({ forges });
    expect(list).toContain("github.com");
    expect(list).toContain("api.github.com");
    expect(list).toContain("codeload.github.com");
    expect(list).toContain("objects.githubusercontent.com");
    expect(list).toContain("uploads.github.com");
  });

  test("an entire entry adds its git, API and login hosts and keeps GitHub's (#4758)", () => {
    const entire: ForgeMap = { "test-region.entire.io": { type: "entire", token: FAKE_SECRET } };
    const list = buildEgressAllowlist({ forges: entire });
    for (const h of [
      "test-region.entire.io",
      "test-region.api.entire.io",
      "us.auth.entire.io",
      ...GITHUB_HOSTS,
    ])
      expect(list).toContain(h);
    // Next to another forge the default does not apply, as before.
    const mixed = buildEgressAllowlist({
      forges: { ...entire, "git.corp.example": { type: "gitea" } },
    });
    expect(mixed).toContain("test-region.api.entire.io");
    expect(mixed).not.toContain("api.github.com");
  });

  test("github.com explicitly typed gitea is NOT treated as github (explicit type wins)", () => {
    const forges: ForgeMap = {
      "github.com": { type: "gitea", baseUrl: "https://github.com" },
    };
    const list = buildEgressAllowlist({ forges });
    expect(list).toContain("github.com");
    expect(list).not.toContain("api.github.com");
  });

  test("gitea forge with baseUrl: key + baseUrl hostname extracted", () => {
    const forges: ForgeMap = {
      "git.example.com": { type: "gitea", baseUrl: "https://git.example.com" },
    };
    const list = buildEgressAllowlist({ forges });
    expect(list).toContain("git.example.com");
    // gitea does NOT add the github well-known set
    expect(list).not.toContain("api.github.com");
  });

  test("gitea baseUrl with different hostname than key: both included", () => {
    const forges: ForgeMap = {
      "git.corp.internal": { type: "gitea", baseUrl: "https://gitea.corp.internal" },
    };
    const list = buildEgressAllowlist({ forges });
    expect(list).toContain("git.corp.internal");
    expect(list).toContain("gitea.corp.internal");
  });

  test("github-type forge with baseUrl: extracts hostname from baseUrl", () => {
    const forges: ForgeMap = {
      "api.mygithub.com": { type: "github", baseUrl: "https://mygithub.com" },
    };
    const list = buildEgressAllowlist({ forges });
    expect(list).toContain("api.mygithub.com");
    expect(list).toContain("mygithub.com");
    // Also adds the well-known set
    expect(list).toContain("api.github.com");
  });

  test("baseUrl on a non-443 port keeps its port; plain http without a port is :80", () => {
    const forges: ForgeMap = {
      "git.a.example": { type: "gitea", baseUrl: "https://git.a.example:3000" },
      "git.b.example": { type: "gitea", baseUrl: "http://git.b.example" },
      "git.c.example": { type: "gitea", baseUrl: "https://git.c.example:443/" },
    };
    const list = buildEgressAllowlist({ forges });
    expect(list).toContain("git.a.example:3000");
    expect(list).toContain("git.b.example:80");
    expect(list).toContain("git.c.example");
    expect(list).not.toContain("git.c.example:443");
  });

  test("extraHosts keep wildcard and port entries, normalized", () => {
    const list = buildEgressAllowlist({
      forges: {},
      extraHosts: ["*.Example.com", "git.example.com:8443", "x.example.com:443", "*.com"],
    });
    expect(list).toContain("*.example.com");
    expect(list).toContain("git.example.com:8443");
    expect(list).toContain("x.example.com");
    expect(list).not.toContain("*.com");
  });

  test("extraHosts appended", () => {
    const list = buildEgressAllowlist({
      forges: {},
      extraHosts: ["custom.example.com", "cdn.myapp.io"],
    });
    expect(list).toContain("custom.example.com");
    expect(list).toContain("cdn.myapp.io");
  });

  test("invalid hosts dropped (empty, no dot, bad chars)", () => {
    const list = buildEgressAllowlist({
      forges: {},
      extraHosts: [
        "", // empty
        "nodot", // no dot
        "bad_chars.com", // underscore not allowed
        "UPPER.COM", // uppercase: normalizes to lower, valid
        "  spaces.com  ", // whitespace trimmed → valid
        "UpperCase.Example.COM", // normalizes to lowercase
      ],
    });
    expect(list).not.toContain("nodot");
    expect(list).not.toContain("bad_chars.com");
    // empty string — just shouldn't be in there
    expect(list.filter((h) => h === "")).toHaveLength(0);
    // uppercase normalizes to lowercase and is valid
    expect(list).toContain("upper.com");
    expect(list).toContain("spaces.com");
    expect(list).toContain("uppercase.example.com");
  });

  test("RFC 1123: leading/trailing-hyphen labels and dot-leading hosts are dropped", () => {
    const list = buildEgressAllowlist({
      forges: {},
      extraHosts: [
        "-foo.com", // leading hyphen in label
        "foo-.com", // trailing hyphen in label
        ".foo.com", // dot-leading host
      ],
    });
    expect(list).not.toContain("-foo.com");
    expect(list).not.toContain("foo-.com");
    expect(list).not.toContain(".foo.com");
  });

  test("deduplication: same host from multiple sources appears once", () => {
    const forges: ForgeMap = {
      "github.com": { type: "github" },
    };
    const list = buildEgressAllowlist({
      forges,
      extraHosts: ["github.com", "api.github.com"],
    });
    const count = (h: string) => list.filter((x) => x === h).length;
    expect(count("github.com")).toBe(1);
    expect(count("api.github.com")).toBe(1);
  });

  test("result is sorted alphabetically", () => {
    const list = buildEgressAllowlist({
      forges: { "github.com": { type: "github" } },
      extraHosts: ["zzz.example.com", "aaa.example.com"],
    });
    const sorted = [...list].sort();
    expect(list).toEqual(sorted);
  });

  test("malformed baseUrl silently skipped", () => {
    const forges: ForgeMap = {
      "git.example.com": { type: "gitea", baseUrl: "not-a-url" },
    };
    // Should not throw, key still included, no garbage host added
    const list = buildEgressAllowlist({ forges });
    expect(list).toContain("git.example.com");
    expect(list.filter((h) => h === "not-a-url")).toHaveLength(0);
  });

  test("multiple forges: only github-typed ones add the well-known set", () => {
    const forges: ForgeMap = {
      "github.com": { type: "github" },
      "git.corp.example.com": { type: "gitea", baseUrl: "https://git.corp.example.com" },
    };
    const list = buildEgressAllowlist({ forges });
    expect(list).toContain("github.com");
    expect(list).toContain("git.corp.example.com");
    // GitHub well-known from github.com entry
    expect(list).toContain("api.github.com");
    // But only once (deduped)
    expect(list.filter((h) => h === "api.github.com")).toHaveLength(1);
  });
});

// ── hostMatchesAllowlist ─────────────────────────────────────────────────────

describe("hostMatchesAllowlist", () => {
  const list = ["anthropic.com", "github.com", "*.foo.io", "git.corp.example:8443"];

  test("exact entry matches only itself (case-insensitive)", () => {
    expect(hostMatchesAllowlist("anthropic.com", list)).toBe(true);
    expect(hostMatchesAllowlist("GITHUB.COM", list)).toBe(true);
    expect(hostMatchesAllowlist("api.anthropic.com", list)).toBe(false);
    expect(hostMatchesAllowlist("gist.github.com", list)).toBe(false);
  });

  test("*.d matches strict subdomains, not d", () => {
    expect(hostMatchesAllowlist("x.foo.io", list)).toBe(true);
    expect(hostMatchesAllowlist("a.b.foo.io", list)).toBe(true);
    expect(hostMatchesAllowlist("foo.io", list)).toBe(false);
    expect(hostMatchesAllowlist("notfoo.io", list)).toBe(false);
  });

  test("a port entry matches its host by name", () => {
    expect(hostMatchesAllowlist("git.corp.example", list)).toBe(true);
  });

  test("non-match and empty allowlist => false", () => {
    expect(hostMatchesAllowlist("evil.com", list)).toBe(false);
    expect(hostMatchesAllowlist("anthropic.com", [])).toBe(false);
  });
});

// ── urlEgressEntry / egressEntryCovered ──────────────────────────────────────

describe("urlEgressEntry", () => {
  test.each([
    ["https://registry.corp/x", "registry.corp"],
    ["https://registry.corp:443/x", "registry.corp"],
    ["https://nexus.corp:8081/x", "nexus.corp:8081"],
    ["http://registry.corp:4873/x", "registry.corp:4873"],
    ["http://registry.corp/x", "registry.corp:80"],
    ["HTTPS://Registry.Corp/x", "registry.corp"],
  ])("%s → %s", (raw, entry) => {
    expect(urlEgressEntry(raw)).toBe(entry);
  });

  test("malformed URL or unholdable host → null", () => {
    expect(urlEgressEntry("not a url")).toBeNull();
    expect(urlEgressEntry("https://localhost/x")).toBeNull();
  });
});

describe("egressEntryCovered", () => {
  const list = ["registry.corp", "nexus.corp:8081", "*.corp.example", "*.svc.example:22"];

  test("covered only when a covering entry opens the same port", () => {
    expect(egressEntryCovered("registry.corp", list)).toBe(true);
    expect(egressEntryCovered("registry.corp:4873", list)).toBe(false);
    expect(egressEntryCovered("nexus.corp:8081", list)).toBe(true);
    expect(egressEntryCovered("nexus.corp", list)).toBe(false);
  });

  test("wildcards cover strict subdomains on their port", () => {
    expect(egressEntryCovered("npm.corp.example", list)).toBe(true);
    expect(egressEntryCovered("corp.example", list)).toBe(false);
    expect(egressEntryCovered("a.svc.example:22", list)).toBe(true);
    expect(egressEntryCovered("a.svc.example", list)).toBe(false);
    expect(egressEntryCovered("*.x.corp.example", list)).toBe(true);
  });

  test("an invalid entry is never covered", () => {
    expect(egressEntryCovered("localhost", list)).toBe(false);
  });
});

// ── normalizeEgressEntry ─────────────────────────────────────────────────────

describe("normalizeEgressEntry", () => {
  test.each([
    ["Registry.Example.com", "registry.example.com"],
    ["  *.Example.com ", "*.example.com"],
    ["git.example.com:8443", "git.example.com:8443"],
    ["*.example.com:22", "*.example.com:22"],
    ["x.com:443", "x.com"],
    ["10.0.0.1", "10.0.0.1"],
  ])("%j → %j", (raw, value) => {
    expect(normalizeEgressEntry(raw)).toBe(value);
  });

  test.each([
    "",
    "localhost",
    "*.com",
    "*x.com",
    "a.*.com",
    "*.*.x.com",
    "*.1.2.3.4",
    "x.com:",
    "x.com:0",
    "x.com:0443",
    "x.com:65536",
    "x.com:22:23",
    "https://x.com",
  ])("%j rejected", (raw) => {
    expect(normalizeEgressEntry(raw)).toBeNull();
  });
});

// ── buildEgressConfig ────────────────────────────────────────────────────────

describe("buildEgressConfig", () => {
  const allowlist = ["api.anthropic.com", "api.github.com", "github.com"];
  const tmpDir = "/tmp/shepherd-agent-42";

  function config(overrides: Partial<Parameters<typeof buildEgressConfig>[1]> = {}): EgressConfig {
    return buildEgressConfig(allowlist, { tmpDir, ...overrides });
  }

  test("one upstream --server per domain", () => {
    const { dnsmasqArgv } = config();
    const servers = dnsmasqArgv.filter((a) => a.startsWith("--server=") && !a.endsWith("/"));
    expect(servers).toHaveLength(allowlist.length);
    for (const domain of allowlist) {
      expect(servers).toContain(`--server=/${domain}/10.0.2.3`);
    }
  });

  // #3923: dnsmasq's /d/ also matches every subdomain; a local-only /*.d/ makes it exact.
  test("each exact domain gets a local-only subdomain blocker", () => {
    const { dnsmasqArgv } = config();
    for (const domain of allowlist) {
      expect(dnsmasqArgv).toContain(`--server=/*.${domain}/`);
    }
  });

  test("a *.d entry resolves subdomains upstream and suppresses d's blocker", () => {
    const { dnsmasqArgv } = buildEgressConfig(["*.foo.io", "foo.io"], { tmpDir });
    expect(dnsmasqArgv).toContain("--server=/*.foo.io/10.0.2.3");
    expect(dnsmasqArgv).toContain("--server=/foo.io/10.0.2.3");
    expect(dnsmasqArgv).not.toContain("--server=/*.foo.io/");
    // --nftset has no *. syntax: one suffix pin on the bare domain serves both
    expect(dnsmasqArgv.filter((a) => a.startsWith("--nftset="))).toEqual([
      "--nftset=/foo.io/inet#egress#allowed",
    ]);
  });

  test("a wildcard entry alone gets no blocker and pins on the bare domain", () => {
    const { dnsmasqArgv } = buildEgressConfig(["*.foo.io:22"], { tmpDir });
    expect(dnsmasqArgv.filter((a) => a.startsWith("--server="))).toEqual([
      "--server=/*.foo.io/10.0.2.3",
    ]);
    expect(dnsmasqArgv).toContain("--nftset=/foo.io/inet#egress#allowed_p22");
  });

  test("d and *.d with different ports share one pin carrying both", () => {
    const { dnsmasqArgv } = buildEgressConfig(["*.foo.io:22", "foo.io"], { tmpDir });
    expect(dnsmasqArgv.filter((a) => a.startsWith("--nftset="))).toEqual([
      "--nftset=/foo.io/inet#egress#allowed_p22,inet#egress#allowed",
    ]);
  });

  test("a wildcard over an ancestor suppresses an exact entry's blocker", () => {
    const { dnsmasqArgv } = buildEgressConfig(["*.corp.io", "git.corp.io"], { tmpDir });
    expect(dnsmasqArgv).toContain("--server=/git.corp.io/10.0.2.3");
    expect(dnsmasqArgv).not.toContain("--server=/*.git.corp.io/");
  });

  test("an exact entry under a wildcard keeps the wildcard's ports in its pin", () => {
    const { dnsmasqArgv } = buildEgressConfig(["*.corp.io", "git.corp.io:2222"], { tmpDir });
    expect(dnsmasqArgv).toContain(
      "--nftset=/git.corp.io/inet#egress#allowed,inet#egress#allowed_p2222",
    );
    expect(dnsmasqArgv).toContain("--nftset=/corp.io/inet#egress#allowed");
  });

  test("a nested wildcard's pin carries the outer wildcard's ports too", () => {
    const { dnsmasqArgv } = buildEgressConfig(["*.corp.io", "*.git.corp.io:22"], { tmpDir });
    expect(dnsmasqArgv).toContain(
      "--nftset=/git.corp.io/inet#egress#allowed_p22,inet#egress#allowed",
    );
  });

  test("a wildcard that is not an ancestor leaves the blocker and pin alone", () => {
    const { dnsmasqArgv } = buildEgressConfig(["*.other.io:22", "git.corp.io"], { tmpDir });
    expect(dnsmasqArgv).toContain("--server=/*.git.corp.io/");
    expect(dnsmasqArgv).toContain("--nftset=/git.corp.io/inet#egress#allowed");
  });

  test("port entries pin into per-port sets; one --nftset per domain lists them all", () => {
    const { dnsmasqArgv } = buildEgressConfig(["git.x.com", "git.x.com:22", "y.com:8443"], {
      tmpDir,
    });
    expect(dnsmasqArgv).toContain(
      "--nftset=/git.x.com/inet#egress#allowed_p22,inet#egress#allowed",
    );
    expect(dnsmasqArgv).toContain("--nftset=/y.com/inet#egress#allowed_p8443");
    expect(dnsmasqArgv.filter((a) => a.startsWith("--server=/git.x.com/"))).toHaveLength(1);
    expect(dnsmasqArgv.filter((a) => a.startsWith("--nftset=/git.x.com/"))).toHaveLength(1);
  });

  test("allowed IPs are open on tcp 443 only — no bare @allowed accept", () => {
    const { nftRuleset } = config();
    expect(nftRuleset).toContain("ip daddr @allowed tcp sport 1-1023 tcp dport 443 accept");
    expect(nftRuleset).not.toMatch(/ip daddr @allowed accept/);
    expect(nftRuleset).not.toContain("allowed_p");
  });

  test("a host:port entry adds its own set and a rule for that port only", () => {
    const { nftRuleset } = buildEgressConfig(["y.com:8443", "z.com:22"], { tmpDir });
    expect(nftRuleset).toContain("set allowed_p22 {");
    expect(nftRuleset).toContain("set allowed_p8443 {");
    expect(nftRuleset).toContain("ip daddr @allowed_p22 tcp dport 22 accept");
    expect(nftRuleset).toContain("ip daddr @allowed_p8443 tcp dport 8443 accept");
    // the 443 set always exists, so the ruleset shape stays fixed
    expect(nftRuleset).toContain("ip daddr @allowed tcp sport 1-1023 tcp dport 443 accept");
  });

  test("one --nftset per domain (443 → the allowed set)", () => {
    const { dnsmasqArgv } = config();
    const sets = dnsmasqArgv.filter((a) => a.startsWith("--nftset="));
    expect(sets).toHaveLength(allowlist.length);
    for (const domain of allowlist) {
      expect(sets).toContain(`--nftset=/${domain}/inet#egress#allowed`);
    }
  });

  test("--filter-AAAA present", () => {
    expect(config().dnsmasqArgv).toContain("--filter-AAAA");
  });

  test("default --min-cache-ttl is 600", () => {
    expect(config().dnsmasqArgv).toContain("--min-cache-ttl=600");
  });

  test("custom minCacheTtl overrides default", () => {
    const { dnsmasqArgv } = config({ minCacheTtl: 300 });
    expect(dnsmasqArgv).toContain("--min-cache-ttl=300");
    expect(dnsmasqArgv).not.toContain("--min-cache-ttl=600");
  });

  test("--log-queries present", () => {
    expect(config().dnsmasqArgv).toContain("--log-queries");
  });

  test("--log-facility points into tmpDir", () => {
    const { dnsmasqArgv } = config();
    expect(dnsmasqArgv).toContain(`--log-facility=${tmpDir}/dns.log`);
  });

  test("-d (not -k), --no-resolv, --no-hosts present", () => {
    const { dnsmasqArgv } = config();
    // -d (--no-daemon): the only foreground mode that starts inside the rootless
    // user+net namespace — -k would EPERM on dropping the unmapped "nobody"
    // supplementary group. -d's stderr logging is suppressed by the runner
    // redirecting dnsmasq's stdio to /dev/null, so nothing leaks to the agent PTY.
    expect(dnsmasqArgv).toContain("-d");
    expect(dnsmasqArgv).not.toContain("-k");
    expect(dnsmasqArgv).toContain("--no-resolv");
    expect(dnsmasqArgv).toContain("--no-hosts");
  });

  test("loopback bind flags present", () => {
    const { dnsmasqArgv } = config();
    expect(dnsmasqArgv).toContain("-i");
    expect(dnsmasqArgv[dnsmasqArgv.indexOf("-i") + 1]).toBe("lo");
    expect(dnsmasqArgv).toContain("--bind-interfaces");
  });

  test("nftRuleset contains inet egress table", () => {
    const { nftRuleset } = config();
    expect(nftRuleset).toContain("table inet egress");
  });

  test("nftRuleset DNATs tap0 hostfwd traffic to the netns loopback (#2889)", () => {
    const { nftRuleset } = config();
    expect(nftRuleset).toContain("table ip devfwd");
    expect(nftRuleset).toContain("type nat hook prerouting priority -100;");
    expect(nftRuleset).toContain('iifname "tap0" ip daddr 10.0.2.100 dnat to 127.0.0.1');
  });

  test("nftRuleset has the allowed set with ipv4_addr + timeout", () => {
    const { nftRuleset } = config();
    expect(nftRuleset).toContain("set allowed");
    expect(nftRuleset).toContain("type ipv4_addr");
    expect(nftRuleset).toContain("flags timeout");
  });

  test("443 goes to the session's proxy, except from the proxy's own source ports", () => {
    const { nftRuleset } = config();
    const nat = nftRuleset.slice(nftRuleset.indexOf("table ip egressnat"));
    expect(nat).toContain("type nat hook output priority -100;");
    expect(nat.indexOf("tcp sport 1-1023 return")).toBeGreaterThan(0);
    expect(nat.indexOf("tcp dport 443 redirect to :443")).toBeGreaterThan(
      nat.indexOf("tcp sport 1-1023 return"),
    );
    expect(nftRuleset).toContain("ip daddr 127.0.0.1 tcp dport 443 accept");
    // No rule opens 443 to an outside address without the source-port condition.
    expect(nftRuleset).not.toContain("@allowed tcp dport 443");
  });

  test("sniProxy: false yields the ruleset from before the proxy", () => {
    const { nftRuleset } = buildEgressConfig(["y.com", "y.com:22"], { tmpDir, sniProxy: false });
    expect(nftRuleset).not.toContain("egressnat");
    expect(nftRuleset).not.toContain("sport 1-1023");
    expect(nftRuleset).not.toContain("127.0.0.1 tcp dport 443");
    expect(nftRuleset).toContain("ip daddr @allowed tcp dport 443 accept");
  });

  test("proxyHosts holds only the patterns open on 443", () => {
    const { proxyHosts } = buildEgressConfig(
      ["a.com", "*.b.com", "c.com:22", "d.com:8443", "e.com:22", "e.com"],
      { tmpDir },
    );
    expect(proxyHosts).toEqual(["a.com", "*.b.com", "e.com"]);
  });

  test("nftRuleset default-drop via policy drop", () => {
    const { nftRuleset } = config();
    expect(nftRuleset).toContain("policy drop");
  });

  test("nftRuleset has loopback accept", () => {
    const { nftRuleset } = config();
    expect(nftRuleset).toContain('oifname "lo" accept');
  });

  test("nftRuleset has established,related accept", () => {
    const { nftRuleset } = config();
    expect(nftRuleset).toContain("ct state established,related accept");
  });

  // Audit N06: the resolver accept is bound to dnsmasq's query-port range, so the agent can't
  // query the upstream resolver directly and bypass the allowlist.
  test("nftRuleset only lets dnsmasq's query ports reach the resolver", () => {
    const { nftRuleset } = config();
    expect(nftRuleset).toContain(
      `ip daddr 10.0.2.3 udp sport ${DNSMASQ_QUERY_PORT_MIN}-${DNSMASQ_QUERY_PORT_MAX} udp dport 53 accept`,
    );
    expect(nftRuleset).not.toContain("ip daddr 10.0.2.3 udp dport 53 accept");
    expect(nftRuleset).not.toContain("tcp dport 53");
  });

  // #4655: one shared source port makes MagicDNS serve the session's lookups one at a time.
  test("dnsmasq spreads upstream queries over the query-port range", () => {
    const { dnsmasqArgv } = config();
    expect(dnsmasqArgv).toContain(`--min-port=${DNSMASQ_QUERY_PORT_MIN}`);
    expect(dnsmasqArgv).toContain(`--max-port=${DNSMASQ_QUERY_PORT_MAX}`);
    expect(dnsmasqArgv.some((a) => a.startsWith("--query-port"))).toBe(false);
    expect(DNSMASQ_QUERY_PORT_MIN).toBeLessThan(DNSMASQ_QUERY_PORT_MAX);
  });

  test("query ports are privileged (the cap-dropped agent can't bind them)", () => {
    expect(DNSMASQ_QUERY_PORT_MAX).toBeLessThan(1024);
    expect(DNSMASQ_QUERY_PORT_MIN).toBeGreaterThan(53);
  });

  test("nftRuleset custom resolver IP propagated", () => {
    const { nftRuleset } = config({ resolver: "192.168.100.1" });
    expect(nftRuleset).toContain(
      `ip daddr 192.168.100.1 udp sport ${DNSMASQ_QUERY_PORT_MIN}-${DNSMASQ_QUERY_PORT_MAX} udp dport 53 accept`,
    );
  });

  test("nftRuleset has ipv6 reject", () => {
    const { nftRuleset } = config();
    expect(nftRuleset).toContain("meta nfproto ipv6 reject");
  });

  test("nftRuleset has tcp reset reject", () => {
    const { nftRuleset } = config();
    expect(nftRuleset).toContain("meta l4proto tcp reject with tcp reset");
  });

  test("nftRuleset has final catch-all reject", () => {
    const { nftRuleset } = config();
    // bare "reject" must be present
    expect(nftRuleset).toMatch(/^\s*reject\s*$/m);
  });

  test("resolvConf exact content", () => {
    expect(config().resolvConf).toBe("nameserver 127.0.0.1\n");
  });

  test("nsswitchConf exact content", () => {
    expect(config().nsswitchConf).toBe("hosts: files dns\n");
  });

  test("custom resolver changes dnsmasq --server entries", () => {
    const { dnsmasqArgv } = config({ resolver: "1.1.1.1" });
    const servers = dnsmasqArgv.filter((a) => a.startsWith("--server="));
    for (const domain of allowlist) {
      expect(servers).toContain(`--server=/${domain}/1.1.1.1`);
      expect(servers).toContain(`--server=/*.${domain}/`);
    }
  });

  test("custom nftSet propagated to --nftset entries", () => {
    const { dnsmasqArgv } = config({ nftSet: "ip#myset#addrs" });
    const sets = dnsmasqArgv.filter((a) => a.startsWith("--nftset="));
    for (const domain of allowlist) {
      expect(sets).toContain(`--nftset=/${domain}/ip#myset#addrs`);
    }
  });

  test("empty allowlist => no --server or --nftset entries", () => {
    const { dnsmasqArgv } = buildEgressConfig([], { tmpDir });
    expect(dnsmasqArgv.filter((a) => a.startsWith("--server="))).toHaveLength(0);
    expect(dnsmasqArgv.filter((a) => a.startsWith("--nftset="))).toHaveLength(0);
  });

  test("invalid nftSet throws a clear error", () => {
    expect(() => config({ nftSet: "../../evil; rm -rf /" })).toThrow(/invalid nftSet/);
    expect(() => config({ nftSet: "" })).toThrow(/invalid nftSet/);
  });

  test("hostGateways: one allow rule each, after the @allowed accept, before ipv6 reject", () => {
    const { nftRuleset } = config({
      hostGateways: [
        { ip: SLIRP_HOST_GATEWAY, port: 7330 },
        { ip: SLIRP_HOST_GATEWAY, port: 54318 },
      ],
    });
    const idxAllowed = nftRuleset.indexOf(
      "ip daddr @allowed tcp sport 1-1023 tcp dport 443 accept",
    );
    const idxIpv6 = nftRuleset.indexOf("meta nfproto ipv6 reject");
    expect(idxAllowed).toBeGreaterThan(-1);
    for (const port of [7330, 54318]) {
      const rule = `ip daddr 10.0.2.2 tcp dport ${port} accept`;
      expect(nftRuleset.split(rule)).toHaveLength(2);
      expect(nftRuleset.indexOf(rule)).toBeGreaterThan(idxAllowed);
      expect(nftRuleset.indexOf(rule)).toBeLessThan(idxIpv6);
    }
  });

  test("hostGateways absent or empty: ruleset has no host gateway and is byte-identical", () => {
    const withGw = config({ hostGateways: [{ ip: SLIRP_HOST_GATEWAY, port: 7330 }] });
    const without = config();
    expect(without.nftRuleset).not.toContain("10.0.2.2");
    expect(config({}).nftRuleset).toBe(without.nftRuleset);
    expect(config({ hostGateways: [] }).nftRuleset).toBe(without.nftRuleset);
    expect(withGw.nftRuleset).not.toBe(without.nftRuleset);
  });

  test("hostGateways: an invalid port or ip in any entry throws a clear error", () => {
    for (const port of [0, -1, 70000, 1.5]) {
      expect(() =>
        config({
          hostGateways: [
            { ip: SLIRP_HOST_GATEWAY, port: 7330 },
            { ip: SLIRP_HOST_GATEWAY, port },
          ],
        }),
      ).toThrow(/invalid hostGateway\.port/);
    }
    expect(() => config({ hostGateways: [{ ip: "10.0.2.2; flush", port: 7330 }] })).toThrow(
      /invalid hostGateway\.ip/,
    );
  });
});

// ── detectEgressHostLoopback ─────────────────────────────────────────────────

describe("detectEgressHostLoopback", () => {
  beforeEach(() => {
    resetEgressHostLoopbackCache();
  });

  test("true for 'slirp4netns version 1.3.3'", () => {
    expect(detectEgressHostLoopback({ versionOutput: () => "slirp4netns version 1.3.3" })).toBe(
      true,
    );
  });

  test("true for exactly the floor '1.0.0'", () => {
    expect(detectEgressHostLoopback({ versionOutput: () => "1.0.0" })).toBe(true);
  });

  test("false for below-floor 'slirp4netns version 0.4.7'", () => {
    expect(detectEgressHostLoopback({ versionOutput: () => "slirp4netns version 0.4.7" })).toBe(
      false,
    );
  });

  test("numeric (not string) comparison: '1.10.0' >= '1.0.0' => true", () => {
    expect(detectEgressHostLoopback({ versionOutput: () => "1.10.0" })).toBe(true);
  });

  test("false for null capture", () => {
    expect(detectEgressHostLoopback({ versionOutput: () => null })).toBe(false);
  });

  test("false for unparseable garbage", () => {
    expect(detectEgressHostLoopback({ versionOutput: () => "no version here" })).toBe(false);
  });

  test("never throws even when versionOutput throws", () => {
    expect(() =>
      detectEgressHostLoopback({
        versionOutput: () => {
          throw new Error("spawn ENOENT");
        },
      }),
    ).not.toThrow();
    resetEgressHostLoopbackCache();
    expect(
      detectEgressHostLoopback({
        versionOutput: () => {
          throw new Error("spawn ENOENT");
        },
      }),
    ).toBe(false);
  });

  test("caches result: second call ignores new deps", () => {
    let calls = 0;
    expect(
      detectEgressHostLoopback({
        versionOutput: () => {
          calls++;
          return "1.3.3";
        },
      }),
    ).toBe(true);
    // Second call with a would-be-false dep still returns the cached true and does not re-probe.
    expect(detectEgressHostLoopback({ versionOutput: () => "0.4.7" })).toBe(true);
    expect(calls).toBe(1);
  });
});

// ── egressMembraneOverrideFlags ───────────────────────────────────────────────

describe("egressMembraneOverrideFlags", () => {
  const tmpDir = "/tmp/shepherd-agent-99";

  test("always emits nsswitch bind", () => {
    const flags = egressMembraneOverrideFlags(tmpDir, { isSymlink: () => false });
    expect(flags).toContain("--ro-bind");
    expect(flags).toContain(`${tmpDir}/nsswitch.conf`);
    expect(flags).toContain("/etc/nsswitch.conf");
    // nsswitch triple
    const idx = flags.indexOf(`${tmpDir}/nsswitch.conf`);
    expect(idx).toBeGreaterThan(0);
    expect(flags[idx - 1]).toBe("--ro-bind");
    expect(flags[idx + 1]).toBe("/etc/nsswitch.conf");
  });

  test("resolv bind target is /etc/resolv.conf when NOT a symlink", () => {
    const flags = egressMembraneOverrideFlags(tmpDir, {
      isSymlink: () => false,
      realpath: (p) => p,
    });
    const idx = flags.indexOf(`${tmpDir}/resolv.conf`);
    expect(idx).toBeGreaterThan(0);
    expect(flags[idx - 1]).toBe("--ro-bind");
    expect(flags[idx + 1]).toBe("/etc/resolv.conf");
  });

  test("resolv bind target follows realpath when /etc/resolv.conf IS a symlink", () => {
    const fakeRealpath = "/run/systemd/resolve/stub-resolv.conf";
    const flags = egressMembraneOverrideFlags(tmpDir, {
      isSymlink: (p) => p === "/etc/resolv.conf",
      realpath: () => fakeRealpath,
    });
    const idx = flags.indexOf(`${tmpDir}/resolv.conf`);
    expect(idx).toBeGreaterThan(0);
    expect(flags[idx - 1]).toBe("--ro-bind");
    expect(flags[idx + 1]).toBe(fakeRealpath);
  });

  test("isSymlink not invoked for paths other than /etc/resolv.conf", () => {
    const probed: string[] = [];
    egressMembraneOverrideFlags(tmpDir, {
      isSymlink: (p) => {
        probed.push(p);
        return false;
      },
    });
    // Should only probe /etc/resolv.conf
    expect(probed).toContain("/etc/resolv.conf");
    expect(probed.filter((p) => p !== "/etc/resolv.conf")).toHaveLength(0);
  });

  test("result is the uid remap, the resolver-dir tmpfs, then two --ro-bind triples", () => {
    const flags = egressMembraneOverrideFlags(tmpDir, { isSymlink: () => false });
    expect(flags).toHaveLength(13);
    expect(flags.slice(5, 7)).toEqual(["--tmpfs", "/run/systemd/resolve"]);
    expect(flags[7]).toBe("--ro-bind");
    expect(flags[10]).toBe("--ro-bind");
  });

  test("systemd-resolved dir is an empty tmpfs, mounted before a resolv.conf target inside it", () => {
    const target = "/run/systemd/resolve/stub-resolv.conf";
    const flags = egressMembraneOverrideFlags(tmpDir, {
      isSymlink: () => true,
      realpath: () => target,
    });
    const tmpfs = flags.findIndex(
      (x, i) => x === "--tmpfs" && flags[i + 1] === "/run/systemd/resolve",
    );
    expect(tmpfs).toBeGreaterThan(-1);
    expect(tmpfs).toBeLessThan(flags.indexOf(target));
  });

  test("maps the agent back to the host uid/gid in a nested user namespace", () => {
    // egress-runner execs bwrap as root of its userns; claude refuses to launch as uid 0.
    const flags = egressMembraneOverrideFlags(tmpDir, {
      isSymlink: () => false,
      uid: 1234,
      gid: 567,
    });
    expect(flags.slice(0, 5)).toEqual(["--unshare-user", "--uid", "1234", "--gid", "567"]);
  });

  test("uid/gid default to the server process ids", () => {
    const flags = egressMembraneOverrideFlags(tmpDir, { isSymlink: () => false });
    expect(flags.slice(0, 5)).toEqual([
      "--unshare-user",
      "--uid",
      String(process.getuid?.()),
      "--gid",
      String(process.getgid?.()),
    ]);
  });

  test("realpath dep only called when resolv.conf is a symlink", () => {
    let realpathCalls = 0;
    egressMembraneOverrideFlags(tmpDir, {
      isSymlink: () => false,
      realpath: () => {
        realpathCalls++;
        return "/etc/resolv.conf";
      },
    });
    expect(realpathCalls).toBe(0);
  });

  test("realpath dep called once when resolv.conf IS a symlink", () => {
    let realpathCalls = 0;
    egressMembraneOverrideFlags(tmpDir, {
      isSymlink: () => true,
      realpath: (p) => {
        realpathCalls++;
        return `/resolved${p}`;
      },
    });
    expect(realpathCalls).toBe(1);
  });
});

describe("egress membrane resolver surface", () => {
  const tmpDir = "/tmp/shepherd-agent-99";
  const membrane = {
    worktreePath: "/repos/proj",
    gitCommonDir: "/repos/proj/.git",
    isolated: false,
    repoPath: "/repos/proj",
    claudeDir: "/home/me/.claude",
    home: "/home/me",
    nodeBinReal: "/usr/bin/node",
  };
  const flags = [
    ...buildMembraneFlags(
      {
        ...membrane,
        extraMounts: egressMembraneOverrideFlags(tmpDir, {
          isSymlink: () => true,
          realpath: () => "/run/systemd/resolve/stub-resolv.conf",
        }),
      },
      { exists: () => false, readdir: () => [] },
    ),
  ];
  const MOUNTS = new Set(["--ro-bind", "--ro-bind-try", "--bind", "--bind-try", "--tmpfs"]);
  const mountDest = (i: number) => (flags[i] === "--tmpfs" ? flags[i + 1] : flags[i + 2]);

  test("the last mount at the systemd-resolved dir is an empty tmpfs", () => {
    const at = flags.flatMap((x, i) =>
      MOUNTS.has(x) && mountDest(i) === "/run/systemd/resolve" ? [x] : [],
    );
    expect(at.at(-1)).toBe("--tmpfs");
  });

  test("only the generated resolv.conf is mounted inside the systemd-resolved dir", () => {
    const inside = flags.flatMap((x, i) =>
      MOUNTS.has(x) && mountDest(i)?.startsWith("/run/systemd/resolve/")
        ? [[flags[i + 1], mountDest(i)]]
        : [],
    );
    expect(inside).toEqual([[`${tmpDir}/resolv.conf`, "/run/systemd/resolve/stub-resolv.conf"]]);
  });

  test("no system bus path is mounted", () => {
    expect(flags.some((x) => x === "/run/dbus" || x.startsWith("/run/dbus/"))).toBe(false);
  });
});

// ── detectEgressBackend ──────────────────────────────────────────────────────

describe("detectEgressBackend", () => {
  // Stable probe dir used by all injected mkdtemp.
  const PROBE_TMP = "/tmp/shepherd-egress-probe-test";
  // Fake runner path that "exists".
  const FAKE_RUNNER = "/fake/scripts/egress-runner.sh";

  /** Build a spy-tracking run function. Calls is an array of [cmd, args[]] pairs. */
  function makeRunSpy(
    exitMap: Record<string, number> = {},
    defaultStatus = 0,
  ): { run: (cmd: string, args: string[]) => { status: number }; calls: [string, string[]][] } {
    const calls: [string, string[]][] = [];
    const run = (cmd: string, args: string[]): { status: number } => {
      calls.push([cmd, [...args]]);
      const status = cmd in exitMap ? (exitMap[cmd] ?? defaultStatus) : defaultStatus;
      return { status };
    };
    return { run, calls };
  }

  /** Minimal passing deps: all tools present, runner returns 0. */
  function passingDeps(runnerExitStatus = 0): EgressBackendProbeDeps {
    const { run } = makeRunSpy({ [FAKE_RUNNER]: runnerExitStatus });
    return {
      run,
      exists: (p: string) => p === FAKE_RUNNER,
      runnerPath: FAKE_RUNNER,
      home: "/home/testuser",
      claudeDir: "/home/testuser/.claude",
      nodeBinReal: "/usr/bin/node",
      writeFile: () => {},
      mkdtemp: () => PROBE_TMP,
      rmdir: () => {},
      isSymlink: () => false,
      realpath: (p: string) => p,
    };
  }

  beforeEach(() => {
    resetEgressBackendCache();
  });

  test("returns 'slirp4netns' when all tools present and runner exits 0", () => {
    const result = detectEgressBackend(passingDeps(0));
    expect(result).toBe("slirp4netns");
  });

  test("returns null when a required tool fails --version", () => {
    // Make 'nft' fail --version; runner should NEVER be called.
    const runnerCalls: string[] = [];
    let mkdtempCalls = 0;
    const deps: EgressBackendProbeDeps = {
      run: (cmd, args) => {
        if (cmd === FAKE_RUNNER) runnerCalls.push(cmd);
        // nft --version returns 1
        if (cmd === "nft" && args[0] === "--version") return { status: 1 };
        return { status: 0 };
      },
      exists: (p) => p === FAKE_RUNNER,
      runnerPath: FAKE_RUNNER,
      home: "/home/testuser",
      claudeDir: "/home/testuser/.claude",
      nodeBinReal: "/usr/bin/node",
      writeFile: () => {},
      mkdtemp: () => {
        mkdtempCalls++;
        return PROBE_TMP;
      },
      rmdir: () => {},
      isSymlink: () => false,
      realpath: (p) => p,
    };
    const result = detectEgressBackend(deps);
    expect(result).toBe(null);
    // Runner must never be invoked when the presence gate fails.
    expect(runnerCalls).toHaveLength(0);
    // Expensive probe (mkdtemp) must be skipped entirely.
    expect(mkdtempCalls).toBe(0);
  });

  test("run throws during --version presence gate: returns null, does not throw, runner never invoked", () => {
    // C2: injected run throws (not returns {status:nonzero}) during tool --version probe.
    let runnerInvoked = false;
    const deps: EgressBackendProbeDeps = {
      run: (cmd) => {
        if (cmd === FAKE_RUNNER) {
          runnerInvoked = true;
          return { status: 0 };
        }
        // throws during the first --version probe
        throw new Error("spawn ENOENT");
      },
      exists: (p) => p === FAKE_RUNNER,
      runnerPath: FAKE_RUNNER,
      home: "/home/testuser",
      claudeDir: "/home/testuser/.claude",
      nodeBinReal: "/usr/bin/node",
      writeFile: () => {},
      mkdtemp: () => PROBE_TMP,
      rmdir: () => {},
      isSymlink: () => false,
      realpath: (p) => p,
    };
    expect(() => detectEgressBackend(deps)).not.toThrow();
    expect(detectEgressBackend(deps)).toBe(null);
    expect(runnerInvoked).toBe(false);
  });

  test("returns null when runner exits nonzero", () => {
    const result = detectEgressBackend(passingDeps(1));
    expect(result).toBe(null);
  });

  test("returns null when runner script does not exist", () => {
    const runnerCalls: string[] = [];
    let mkdtempCalls = 0;
    const deps: EgressBackendProbeDeps = {
      ...passingDeps(0),
      exists: () => false, // runner not found
      run: (cmd) => {
        if (cmd === FAKE_RUNNER) runnerCalls.push(cmd);
        return { status: 0 };
      },
      mkdtemp: () => {
        mkdtempCalls++;
        return PROBE_TMP;
      },
    };
    const result = detectEgressBackend(deps);
    expect(result).toBe(null);
    expect(runnerCalls).toHaveLength(0);
    // Expensive probe (mkdtemp) must be skipped when runner is absent.
    expect(mkdtempCalls).toBe(0);
  });

  test("caches result: second call does not re-run anything", () => {
    const { run, calls } = makeRunSpy({ [FAKE_RUNNER]: 0 });
    const deps: EgressBackendProbeDeps = {
      run,
      exists: (p) => p === FAKE_RUNNER,
      runnerPath: FAKE_RUNNER,
      home: "/home/testuser",
      claudeDir: "/home/testuser/.claude",
      nodeBinReal: "/usr/bin/node",
      writeFile: () => {},
      mkdtemp: () => PROBE_TMP,
      rmdir: () => {},
      isSymlink: () => false,
      realpath: (p) => p,
    };

    const first = detectEgressBackend(deps);
    const callsAfterFirst = calls.length;
    const second = detectEgressBackend(deps);

    expect(first).toBe("slirp4netns");
    expect(second).toBe("slirp4netns");
    // No additional calls on the second invocation.
    expect(calls.length).toBe(callsAfterFirst);
  });

  test("resetEgressBackendCache forces a re-probe", () => {
    const { run, calls } = makeRunSpy({ [FAKE_RUNNER]: 0 });
    const deps: EgressBackendProbeDeps = {
      run,
      exists: (p) => p === FAKE_RUNNER,
      runnerPath: FAKE_RUNNER,
      home: "/home/testuser",
      claudeDir: "/home/testuser/.claude",
      nodeBinReal: "/usr/bin/node",
      writeFile: () => {},
      mkdtemp: () => PROBE_TMP,
      rmdir: () => {},
      isSymlink: () => false,
      realpath: (p) => p,
    };

    detectEgressBackend(deps);
    const callsAfterFirst = calls.length;

    resetEgressBackendCache();
    detectEgressBackend(deps);
    const callsAfterSecond = calls.length;

    // After reset, the probe must have re-run (more calls total).
    expect(callsAfterSecond).toBeGreaterThan(callsAfterFirst);
  });

  test("runner invoked as: <runner> --tmp <dir> -- bwrap <flags> -- /bin/sh -c <uid check>", () => {
    const runnerArgvCapture: { cmd: string; args: string[] }[] = [];
    const deps: EgressBackendProbeDeps = {
      run: (cmd, args) => {
        if (cmd === FAKE_RUNNER) runnerArgvCapture.push({ cmd, args: [...args] });
        return { status: 0 };
      },
      exists: (p) => p === FAKE_RUNNER,
      runnerPath: FAKE_RUNNER,
      home: "/home/testuser",
      claudeDir: "/home/testuser/.claude",
      nodeBinReal: "/usr/bin/node",
      writeFile: () => {},
      mkdtemp: () => PROBE_TMP,
      rmdir: () => {},
      isSymlink: () => false,
      realpath: (p) => p,
    };

    detectEgressBackend(deps);

    expect(runnerArgvCapture).toHaveLength(1);
    const captured = runnerArgvCapture[0];
    if (!captured) throw new Error("runner was not invoked");
    const { args } = captured;

    // First two args: --tmp <probeDir>
    expect(args[0]).toBe("--tmp");
    expect(args[1]).toBe(PROBE_TMP);
    // Third arg: --
    expect(args[2]).toBe("--");
    // Inner argv starts with bwrap
    expect(args[3]).toBe("bwrap");

    // Inner argv must contain the egress override flags:
    // --ro-bind <tmpDir>/nsswitch.conf /etc/nsswitch.conf
    // --ro-bind <tmpDir>/resolv.conf /etc/resolv.conf
    expect(args).toContain(`${PROBE_TMP}/nsswitch.conf`);
    expect(args).toContain(`${PROBE_TMP}/resolv.conf`);

    // Tail: -- /bin/sh -c <fails as root> (claude refuses to launch as uid 0)
    const lastFour = args.slice(-4);
    expect(lastFour).toEqual(["--", "/bin/sh", "-c", 'test "$(id -u)" != 0']);
  });

  test("runner is never called when missing tool causes early return", () => {
    const runCalls: string[] = [];
    const deps: EgressBackendProbeDeps = {
      run: (cmd) => {
        runCalls.push(cmd);
        // slirp4netns missing
        if (cmd === "slirp4netns") return { status: 127 };
        return { status: 0 };
      },
      exists: (p) => p === FAKE_RUNNER,
      runnerPath: FAKE_RUNNER,
      home: "/home/testuser",
      claudeDir: "/home/testuser/.claude",
      nodeBinReal: "/usr/bin/node",
      writeFile: () => {},
      mkdtemp: () => PROBE_TMP,
      rmdir: () => {},
      isSymlink: () => false,
      realpath: (p) => p,
    };
    detectEgressBackend(deps);
    expect(runCalls).not.toContain(FAKE_RUNNER);
  });

  test("handles thrown exceptions from run gracefully (returns null)", () => {
    const deps: EgressBackendProbeDeps = {
      run: (cmd) => {
        if (cmd === FAKE_RUNNER) throw new Error("unexpected spawn failure");
        return { status: 0 };
      },
      exists: (p) => p === FAKE_RUNNER,
      runnerPath: FAKE_RUNNER,
      home: "/home/testuser",
      claudeDir: "/home/testuser/.claude",
      nodeBinReal: "/usr/bin/node",
      writeFile: () => {},
      mkdtemp: () => PROBE_TMP,
      rmdir: () => {},
      isSymlink: () => false,
      realpath: (p) => p,
    };
    expect(() => detectEgressBackend(deps)).not.toThrow();
    expect(detectEgressBackend(deps)).toBe(null);
  });

  test("rmdir is always called (cleanup even on runner failure)", () => {
    let cleaned = false;
    const deps: EgressBackendProbeDeps = {
      ...passingDeps(1), // runner fails
      rmdir: () => {
        cleaned = true;
      },
    };
    detectEgressBackend(deps);
    expect(cleaned).toBe(true);
  });

  test("rmdir called even when runner throws", () => {
    let cleaned = false;
    const deps: EgressBackendProbeDeps = {
      run: (cmd) => {
        if (cmd === FAKE_RUNNER) throw new Error("crash");
        return { status: 0 };
      },
      exists: (p) => p === FAKE_RUNNER,
      runnerPath: FAKE_RUNNER,
      home: "/home/testuser",
      claudeDir: "/home/testuser/.claude",
      nodeBinReal: "/usr/bin/node",
      writeFile: () => {},
      mkdtemp: () => PROBE_TMP,
      rmdir: () => {
        cleaned = true;
      },
      isSymlink: () => false,
      realpath: (p) => p,
    };
    detectEgressBackend(deps);
    expect(cleaned).toBe(true);
  });
});

// ── spawn orchestration prep ───────────────────────────────────────────────────

// ── refreshEgressBackend (#3459) ─────────────────────────────────────────────

describe("refreshEgressBackend", () => {
  const PROBE_TMP = "/tmp/shepherd-egress-refresh-test";
  const FAKE_RUNNER = "/fake/scripts/egress-runner.sh";

  /** Deps whose async capture reports `missing` tools as absent (exit 127) and the runner as `runnerExit`. */
  function refreshDeps(
    opts: { missing?: string[]; runnerExit?: number; slirpVersion?: string; calls?: string[] } = {},
  ): EgressRefreshDeps {
    const missing = new Set(opts.missing ?? []);
    return {
      runCapture: async (cmd: string): Promise<EgressCapturedRun> => {
        opts.calls?.push(cmd);
        if (missing.has(cmd)) return { status: 127, output: "" };
        if (cmd === FAKE_RUNNER) return { status: opts.runnerExit ?? 0, output: "probe out" };
        if (cmd === "slirp4netns")
          return { status: 0, output: opts.slirpVersion ?? "slirp4netns version 1.2.0" };
        return { status: 0, output: "" };
      },
      exists: (p: string) => p === FAKE_RUNNER,
      runnerPath: FAKE_RUNNER,
      home: "/home/testuser",
      claudeDir: "/home/testuser/.claude",
      nodeBinReal: "/usr/bin/node",
      writeFile: () => {},
      mkdtemp: () => PROBE_TMP,
      rmdir: () => {},
      isSymlink: () => false,
      realpath: (p: string) => p,
    };
  }

  const throwingRun = (): { status: number } => {
    throw new Error("sync probe must not run — the cache should answer");
  };

  beforeEach(() => {
    resetEgressBackendCache();
    resetEgressHostLoopbackCache();
  });

  test("names exactly the missing tools, caches null, never runs the self-test", async () => {
    const calls: string[] = [];
    const facts = await refreshEgressBackend(
      refreshDeps({ missing: ["slirp4netns", "dnsmasq"], calls }),
    );
    expect(facts).toEqual({ backend: null, missingTools: ["slirp4netns", "dnsmasq"] });
    expect(calls).not.toContain(FAKE_RUNNER);
    expect(detectEgressBackend({ run: throwingRun })).toBe(null);
  });

  test("all tools present + self-test exit 0 → slirp4netns, and the sync spawn path reads it from cache", async () => {
    const facts = await refreshEgressBackend(refreshDeps());
    expect(facts).toEqual({ backend: "slirp4netns", missingTools: [] });
    expect(detectEgressBackend({ run: throwingRun })).toBe("slirp4netns");
  });

  test("re-probe after install flips a cached null to slirp4netns (no restart)", async () => {
    await refreshEgressBackend(refreshDeps({ missing: ["dnsmasq"] }));
    expect(detectEgressBackend({ run: throwingRun })).toBe(null);
    await refreshEgressBackend(refreshDeps());
    expect(detectEgressBackend({ run: throwingRun })).toBe("slirp4netns");
  });

  test("self-test non-zero → null with no missing tools", async () => {
    const facts = await refreshEgressBackend(refreshDeps({ runnerExit: 1 }));
    expect(facts).toEqual({ backend: null, missingTools: [] });
    expect(detectEgressBackend({ run: throwingRun })).toBe(null);
  });

  test("missing runner script → null with no missing tools", async () => {
    const deps = { ...refreshDeps(), exists: () => false };
    expect(await refreshEgressBackend(deps)).toEqual({ backend: null, missingTools: [] });
  });

  test("a probe that cannot complete rejects and leaves the cache untouched", async () => {
    await refreshEgressBackend(refreshDeps());
    const deps: EgressRefreshDeps = {
      ...refreshDeps(),
      runCapture: async () => {
        throw new Error("timed out");
      },
    };
    let rejected = false;
    await refreshEgressBackend(deps).catch(() => {
      rejected = true;
    });
    expect(rejected).toBe(true);
    expect(detectEgressBackend({ run: throwingRun })).toBe("slirp4netns");
  });

  test("re-derives host-loopback support from the freshly installed slirp4netns", async () => {
    expect(detectEgressHostLoopback({ versionOutput: () => null })).toBe(false);
    await refreshEgressBackend(refreshDeps({ slirpVersion: "slirp4netns version 1.2.0" }));
    expect(detectEgressHostLoopback({ versionOutput: () => null })).toBe(true);
  });
});

describe("egressRunnerPath", () => {
  test("resolves to an absolute scripts/egress-runner.sh that exists", () => {
    const p = egressRunnerPath();
    expect(p.startsWith("/")).toBe(true);
    expect(p.endsWith("/scripts/egress-runner.sh")).toBe(true);
    expect(existsSync(p)).toBe(true);
  });
});

describe("egressTmpDir", () => {
  test("deterministic per-session path under the user runtime dir, off world-writable /tmp", () => {
    const savedXdg = process.env.XDG_RUNTIME_DIR;
    // Pin the base independently (not via shepherdRuntimeDir — that would be tautological)
    // so the assertion actually proves the path left /tmp.
    process.env.XDG_RUNTIME_DIR = "/run/user/9999";
    try {
      const d = egressTmpDir("sess-123");
      expect(d).toBe(join("/run/user/9999", "shepherd", "egress", "sess-123"));
      // The old world-writable location is gone.
      expect(d).not.toBe(join(tmpdir(), "shepherd-egress", "sess-123"));
      expect(egressTmpDir("sess-123")).toBe(d); // stable
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = savedXdg;
    }
  });
});

describe("wrapEgress", () => {
  test("prefixes runner --tmp <dir> -- before the bwrap argv", () => {
    const out = wrapEgress(
      ["bwrap", "--ro-bind", "/usr", "/usr", "--", "claude"],
      "/tmp/x",
      "/run.sh",
    );
    expect(out).toEqual([
      "/run.sh",
      "--tmp",
      "/tmp/x",
      "--",
      "bwrap",
      "--ro-bind",
      "/usr",
      "/usr",
      "--",
      "claude",
    ]);
  });

  test("defaults runnerPath to egressRunnerPath()", () => {
    const out = wrapEgress(["bwrap"], "/tmp/x");
    expect(out[0]).toBe(egressRunnerPath());
  });
});

describe("writeEgressConfigFiles", () => {
  test("creates the dir and writes all four artefacts", () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-write-test-"));
    const target = join(dir, "nested", "sess");
    try {
      const cfg = buildEgressConfig(["api.anthropic.com"], { tmpDir: target });
      writeEgressConfigFiles(target, cfg);
      expect(readFileSync(join(target, "egress.nft"), "utf8")).toBe(cfg.nftRuleset);
      expect(readFileSync(join(target, "dnsmasq.argv"), "utf8")).toBe(cfg.dnsmasqArgv.join("\n"));
      expect(readFileSync(join(target, "resolv.conf"), "utf8")).toBe(cfg.resolvConf);
      expect(readFileSync(join(target, "nsswitch.conf"), "utf8")).toBe(cfg.nsswitchConf);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("removeEgressTmp / sweepEgressTmp", () => {
  test("removeEgressTmp deletes one session dir; missing is a no-op", () => {
    const id = `rm-test-${process.pid}-${Date.now()}`;
    const dir = egressTmpDir(id);
    mkdirSync(dir, { recursive: true });
    expect(existsSync(dir)).toBe(true);
    removeEgressTmp(id);
    expect(existsSync(dir)).toBe(false);
    expect(() => removeEgressTmp(id)).not.toThrow(); // idempotent
  });

  test("sweepEgressTmp removes orphans, preserves live ids", () => {
    const live = `sweep-live-${process.pid}-${Date.now()}`;
    const dead = `sweep-dead-${process.pid}-${Date.now()}`;
    const liveDir = egressTmpDir(live);
    const deadDir = egressTmpDir(dead);
    mkdirSync(liveDir, { recursive: true });
    mkdirSync(deadDir, { recursive: true });
    try {
      sweepEgressTmp([live]);
      expect(existsSync(liveDir)).toBe(true); // live id preserved
      expect(existsSync(deadDir)).toBe(false); // orphan swept
    } finally {
      rmSync(liveDir, { recursive: true, force: true });
      rmSync(deadDir, { recursive: true, force: true });
    }
  });

  test("sweepEgressTmp is a no-op when the root dir is absent", () => {
    // Best-effort: even if the root doesn't exist, no throw.
    expect(() => sweepEgressTmp(["whatever"])).not.toThrow();
  });
});
