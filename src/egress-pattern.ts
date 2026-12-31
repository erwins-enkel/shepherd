/**
 * Hostname syntax + allowlist pattern matching, shared by the server's egress config
 * (`src/egress.ts`) and the per-session 443 proxy (`scripts/egress-sni-proxy.ts`).
 * Dependency-free: the proxy is its own small process.
 */

/**
 * RFC 1123 hostname: each label starts+ends with alphanumeric, hyphens in the middle;
 * requires ≥2 labels (dot-separated), so bare names and leading/trailing-hyphen labels
 * (e.g. -foo.com, foo-.com, .foo.com) are rejected.
 */
export const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export const IPV4_RE = /^\d+(\.\d+)+$/;

/** Whether allowlist pattern `pattern` (`d` / `*.d`) covers `target` (a host or `*.host`). */
export function patternCovers(pattern: string, target: string): boolean {
  if (!pattern.startsWith("*.")) return target === pattern;
  const base = pattern.slice(2);
  return target.endsWith(`.${base}`) || target === pattern;
}
