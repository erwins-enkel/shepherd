#!/usr/bin/env bash
# Refresh every tracked bun.lock and Cargo.lock within the existing manifest ranges (#4713).
# Manifests stay untouched; raising ranges is Dependabot's job. Run by
# .github/workflows/lockfile-refresh.yml. Stops at the first package that fails.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

die() {
  echo "✗ lockfile refresh: $*" >&2
  exit 1
}

# In a subshell, so the EXIT trap restores this package's manifest on every way out.
refresh_bun() (
  cd "$1"
  backup="$(mktemp)"
  cp package.json "$backup"
  trap 'cat "$backup" > package.json; rm -f "$backup"' EXIT

  # `bun update` also raises the ranges in package.json. Put the manifest back and let a second
  # resolve write the original ranges into the lockfile; it keeps the updated versions.
  # Don't delete bun.lock and re-resolve instead: that writes lockfileVersion 2, which the
  # oldest Bun we support (MIN_BUN_VERSION in src/runtime-guard.ts) can't read.
  # The minimum release age comes from the package's bunfig.toml.
  bun update --lockfile-only
  cat "$backup" > package.json
  bun install --lockfile-only

  # Bun only warns when a package moves past its patch, then installs it unpatched.
  patched="$(jq -r '.patchedDependencies // {} | keys[]' package.json)"
  while IFS= read -r dep; do
    [ -z "$dep" ] || grep -qF "[\"$dep\"" bun.lock ||
      die "$1: $dep is patched but no longer in bun.lock; port or drop its patch"
  done <<<"$patched"
)

refresh_cargo() (
  cd "$1"
  # 3 days, like minimumReleaseAge in each bunfig.toml and `cooldown` in .github/dependabot.yml.
  CARGO_REGISTRY_GLOBAL_MIN_PUBLISH_AGE="3 days" cargo update
)

bun_locks="$(git ls-files -- bun.lock '*/bun.lock')"
cargo_locks="$(git ls-files -- Cargo.lock '*/Cargo.lock')"
[ -n "$bun_locks" ] || die "no tracked bun.lock found"
[ -n "$cargo_locks" ] || die "no tracked Cargo.lock found"

# Older Cargo ignores the minimum publish age without an error.
cargo_version="$(cargo --version | cut -d' ' -f2)"
printf '1.100.0\n%s\n' "$cargo_version" | sort -VC ||
  die "Cargo $cargo_version can't enforce a minimum publish age; need 1.100.0 or newer"

while IFS= read -r lock; do
  echo "── $lock"
  refresh_bun "$(dirname "$lock")"
done <<<"$bun_locks"

while IFS= read -r lock; do
  echo "── $lock"
  refresh_cargo "$(dirname "$lock")"
done <<<"$cargo_locks"
