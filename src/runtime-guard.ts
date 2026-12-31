// Keep in sync with deploy/install.sh and native LocalServerEnvironment. 1.4.0: first Bun whose
// net.connect honours `localPort`, which scripts/egress-sni-proxy.ts depends on.
export const MIN_BUN_VERSION = "1.4.0";

export function bunTooOld(version: string): boolean {
  return Bun.semver.order(version, MIN_BUN_VERSION) < 0;
}
