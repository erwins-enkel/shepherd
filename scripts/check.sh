#!/usr/bin/env bash
# Fast check entry point (#4582) for humans, the stop gate and anyone wanting the hook's
# static checks without pushing. Delegates to the pre-push lanes (scripts/pre-push.ts →
# buildLanes is the ONE step list); see docs/development.md.
#
#   scripts/check.sh         delta vs the origin/main merge base, incl. uncommitted + untracked
#   scripts/check.sh --all   whole repo (all lint, all type/build lanes)
#
# Success: one stdout line. Failure: exit 1, stderr ends with the failing step's name and
# the tail of its output. Offline and worktree-only (no fallow download, no git fetch), so
# it runs inside a standard-tier membrane. Exception: the first run that lints `.github/`
# downloads the pinned arbitre into node_modules/.cache.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
# Bun caches transpiled .ts under $HOME by default; keep that write inside TMPDIR.
export BUN_RUNTIME_TRANSPILER_CACHE_PATH="${BUN_RUNTIME_TRANSPILER_CACHE_PATH:-${TMPDIR:-/tmp}/bun-transpiler-cache}"
exec bun scripts/pre-push.ts --check "$@"
