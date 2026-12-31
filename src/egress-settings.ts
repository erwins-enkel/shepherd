/**
 * Global egress settings: the standard allowed hosts repos opt into, and the muted hosts the
 * firewall still blocks but never reports. Single source for the setting keys, the seeded mute
 * defaults and how a repo's `egressIncludeStandard` resolves. The standard set a repo gets is the
 * package registries (STANDARD_REGISTRY_HOSTS) plus the operator's curated list.
 */

import { ANDROID_REGISTRY_HOSTS, STANDARD_REGISTRY_HOSTS } from "../shared/egress-trusted-hosts";
import { hostMatchesAllowlist, normalizeEgressEntry } from "./egress";

export const EGRESS_STANDARD_HOSTS_SETTING = "egressStandardHosts";
export const EGRESS_STANDARD_DEFAULT_SETTING = "egressStandardDefault";
export const EGRESS_MUTED_HOSTS_SETTING = "egressMutedHosts";

/** How a repo uses the standard allowed hosts: follow the global default, or pin on/off. */
export type EgressIncludeStandard = "inherit" | "on" | "off";
export const EGRESS_INCLUDE_STANDARD_VALUES: readonly EgressIncludeStandard[] = [
  "inherit",
  "on",
  "off",
];

export function isEgressIncludeStandard(v: unknown): v is EgressIncludeStandard {
  return typeof v === "string" && (EGRESS_INCLUDE_STANDARD_VALUES as readonly string[]).includes(v);
}

/** Telemetry hosts muted out of the box; replaced by the operator's list once they edit it. */
export const EGRESS_MUTED_DEFAULTS: readonly string[] = [
  "*.datadoghq.com",
  "*.datadoghq.eu",
  "browser-intake-datadoghq.com",
  "browser-intake-us3-datadoghq.com",
  "browser-intake-us5-datadoghq.com",
  "browser-intake-ap1-datadoghq.com",
  "browser-intake-datadoghq.eu",
  "ph.varlock.dev",
  "telemetry.vercel.com",
];

export interface EgressGlobals {
  standardHosts: string[];
  standardDefault: boolean;
  mutedHosts: string[];
}

/** A muted entry: `[*.]host`, no port (a mute is about names, not ports). Null to reject. */
export function normalizeMutedEntry(raw: string): string | null {
  return raw.includes(":") ? null : normalizeEgressEntry(raw);
}

function parseList(raw: string | null, normalize: (h: string) => string | null): string[] | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return null;
    return v.flatMap((h) => {
      const n = typeof h === "string" ? normalize(h) : null;
      return n === null ? [] : [n];
    });
  } catch {
    return null;
  }
}

/** The effective global egress settings; absent or unreadable values fall back to defaults. */
export function readEgressGlobals(store: {
  getSetting(key: string): string | null;
}): EgressGlobals {
  return {
    standardHosts:
      parseList(store.getSetting(EGRESS_STANDARD_HOSTS_SETTING), normalizeEgressEntry) ?? [],
    standardDefault: store.getSetting(EGRESS_STANDARD_DEFAULT_SETTING) === "1",
    mutedHosts: parseList(store.getSetting(EGRESS_MUTED_HOSTS_SETTING), normalizeMutedEntry) ?? [
      ...EGRESS_MUTED_DEFAULTS,
    ],
  };
}

/** Whether a repo with `mode` includes the standard hosts under `globals`. */
function includesStandard(
  mode: EgressIncludeStandard | undefined,
  globals: Pick<EgressGlobals, "standardDefault">,
): boolean {
  return mode === "on" || ((mode ?? "inherit") === "inherit" && globals.standardDefault);
}

/** The standard hosts a repo with `mode` adds to its egress allowlist: the trusted package
 *  registries plus the curated standard hosts (deduped), or none when it doesn't include the set. */
export function standardHostsFor(
  mode: EgressIncludeStandard | undefined,
  globals: Pick<EgressGlobals, "standardDefault" | "standardHosts">,
): string[] {
  if (!includesStandard(mode, globals)) return [];
  return [...new Set([...STANDARD_REGISTRY_HOSTS, ...globals.standardHosts])];
}

/** Hosts the Android SDK switch adds to a repo's egress allowlist. The release-assets host is where
 *  services.gradle.org redirects a Gradle distribution download; it serves any GitHub release, so
 *  it is not rated trusted. */
export function androidHostsFor(enabled: boolean | undefined): string[] {
  return enabled ? [...ANDROID_REGISTRY_HOSTS, "release-assets.githubusercontent.com"] : [];
}

/** What the emulated Android system itself looks up by itself. Muted in a session with the Android SDK
 *  switch: they would use up most of the report cap. Still blocked. */
export const ANDROID_GUEST_HOSTS: readonly string[] = [
  "android-safebrowsing.google.com",
  "android.googleapis.com",
  "android.clients.google.com",
  "app-measurement.com",
  "connectivitycheck.gstatic.com",
  "digitalassetlinks.googleapis.com",
  "firebaseinstallations.googleapis.com",
  "fonts.gstatic.com",
  "geller-pa.googleapis.com",
  "gmscompliance-pa.googleapis.com",
  "pagead2.googlesyndication.com",
  "play-fe.googleapis.com",
  "play.googleapis.com",
  "time.android.com",
  "time.google.com",
  "ts43.eas3.msg.t-mobile.com",
  "www.google.com",
  "www.googleapis.com",
  "www.gstatic.com",
];

/** The hosts to mute in a session, given its part of the Android SDK switch. */
export function androidMutedHosts(android: object | null): readonly string[] | undefined {
  return android ? ANDROID_GUEST_HOSTS : undefined;
}

/** Whether a blocked `host` is muted (still blocked, never reported). */
export function isEgressMuted(host: string, mutedHosts: string[]): boolean {
  return hostMatchesAllowlist(host, mutedHosts);
}
