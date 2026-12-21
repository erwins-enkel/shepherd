// Trusted egress hosts (#3922): package registries and vendor CDNs where only the vendor serves
// content. Exact hostnames only — no wildcards, so a lookalike never rides along.
//  - STANDARD_REGISTRY_HOSTS: the package registries the server's standard egress set always
//    includes, alongside the operator's curated standard hosts.
//  - TRUSTED_EGRESS_HOSTS: those plus the container registries, which the web UI rates trusted
//    (one-click Allow) but never adds by default: a push there needs only credentials the agent
//    may hold, so they stay a per-repo opt-in.

export const STANDARD_REGISTRY_HOSTS: readonly string[] = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "api.nuget.org",
  "nodejs.org",
  "static.rust-lang.org",
];

export const TRUSTED_EGRESS_HOSTS: readonly string[] = [
  ...STANDARD_REGISTRY_HOSTS,
  "ghcr.io",
  "registry-1.docker.io",
  "auth.docker.io",
  "production.cloudflare.docker.com",
];
