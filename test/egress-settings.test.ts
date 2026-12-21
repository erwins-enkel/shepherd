import { test, expect } from "bun:test";
import { STANDARD_REGISTRY_HOSTS } from "../shared/egress-trusted-hosts";
import {
  EGRESS_MUTED_DEFAULTS,
  EGRESS_MUTED_HOSTS_SETTING,
  EGRESS_STANDARD_DEFAULT_SETTING,
  EGRESS_STANDARD_HOSTS_SETTING,
  isEgressMuted,
  normalizeMutedEntry,
  readEgressGlobals,
  standardHostsFor,
} from "../src/egress-settings";

function fakeStore(values: Record<string, string>) {
  return { getSetting: (k: string) => values[k] ?? null };
}

test("absent settings: empty standard list, default off, seeded mutes", () => {
  expect(readEgressGlobals(fakeStore({}))).toEqual({
    standardHosts: [],
    standardDefault: false,
    mutedHosts: [...EGRESS_MUTED_DEFAULTS],
  });
});

test("a stored muted list replaces the defaults, even when empty", () => {
  const g = readEgressGlobals(fakeStore({ [EGRESS_MUTED_HOSTS_SETTING]: "[]" }));
  expect(g.mutedHosts).toEqual([]);
});

test("stored lists are normalized; bad entries drop; bad JSON falls back", () => {
  const g = readEgressGlobals(
    fakeStore({
      [EGRESS_STANDARD_HOSTS_SETTING]: JSON.stringify([
        "Registry.npmjs.org",
        "nope",
        3,
        "x.dev:8080",
      ]),
      [EGRESS_STANDARD_DEFAULT_SETTING]: "1",
      [EGRESS_MUTED_HOSTS_SETTING]: "{not json",
    }),
  );
  expect(g.standardHosts).toEqual(["registry.npmjs.org", "x.dev:8080"]);
  expect(g.standardDefault).toBe(true);
  expect(g.mutedHosts).toEqual([...EGRESS_MUTED_DEFAULTS]);
});

test("standardHostsFor resolves inherit/on/off against the default", () => {
  const hosts = ["cdn.playwright.dev"];
  const included = [...STANDARD_REGISTRY_HOSTS, "cdn.playwright.dev"];
  for (const [mode, def, want] of [
    ["inherit", false, []],
    ["inherit", true, included],
    [undefined, true, included],
    ["on", false, included],
    ["off", true, []],
  ] as const) {
    expect(standardHostsFor(mode, { standardDefault: def, standardHosts: hosts })).toEqual([
      ...want,
    ]);
  }
});

test("standardHostsFor always brings the trusted registries, deduped against the curated list", () => {
  const empty = standardHostsFor("on", { standardDefault: false, standardHosts: [] });
  expect(empty).toEqual([...STANDARD_REGISTRY_HOSTS]);
  expect(empty).toContain("pypi.org");
  expect(empty).toContain("files.pythonhosted.org");
  for (const h of ["ghcr.io", "registry-1.docker.io", "auth.docker.io"])
    expect(empty).not.toContain(h);
  const dup = standardHostsFor("on", {
    standardDefault: false,
    standardHosts: ["pypi.org", "x.dev"],
  });
  expect(dup.filter((h) => h === "pypi.org")).toHaveLength(1);
  expect(dup).toEqual([...STANDARD_REGISTRY_HOSTS, "x.dev"]);
});

test("muted entries take no port", () => {
  expect(normalizeMutedEntry("*.DataDogHQ.com")).toBe("*.datadoghq.com");
  expect(normalizeMutedEntry("ph.varlock.dev:443")).toBeNull();
  expect(normalizeMutedEntry("ph.varlock.dev:8443")).toBeNull();
  expect(normalizeMutedEntry("nodot")).toBeNull();
});

test("isEgressMuted: exact host, or *. for strict subdomains", () => {
  const muted = ["*.datadoghq.com", "ph.varlock.dev"];
  expect(isEgressMuted("http-intake.logs.us5.datadoghq.com", muted)).toBe(true);
  expect(isEgressMuted("datadoghq.com", muted)).toBe(false);
  expect(isEgressMuted("PH.varlock.dev", muted)).toBe(true);
  expect(isEgressMuted("x.ph.varlock.dev", muted)).toBe(false);
});
