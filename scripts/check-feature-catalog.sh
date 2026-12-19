#!/usr/bin/env bash
# Feature-catalog gate: a feat PR that ships user-facing UI must register itself
# in the What's-New / coachmark catalog (ui/src/lib/feature-announcements/entries/).
#
# The failure mode (see issue #299): a `feat` PR adds a user-facing capability,
# builds clean, passes CI, deploys — and silently never adds its catalog entry,
# so the What's-New drawer + first-view coachmarks rot and stop reflecting reality.
# This is the same silent-incompleteness the i18n `check:i18n` gate prevents.
#
# A perfect "did this ship a user-facing feature?" check is undecidable, so this
# is a pragmatic heuristic: a `feat(...)` commit + a diff touching user-facing UI
# ⇒ a catalog fragment must have been touched in the same range. Genuinely non-surfacing
# feats (server-only, internal plumbing, mislabeled refactors) opt out LOUDLY via
# a documented token — never a silent bypass.
#
# KNOWN HOLES (a heuristic, not a proof — review still matters):
#   • feat-label dependency: a user-facing feature mislabeled `fix:`/`chore:`/etc.
#     carries no `feat(...)` subject, so the gate never fires for it. Conventional-
#     commit discipline is the only thing closing this hole.
#   • UI_GLOBS scope: only ui/src/lib/components/** and ui/src/routes/** count as
#     "user-facing". A feat surfacing UX purely via other ui/src/lib/ code (api.ts,
#     stores, actions, etc.) without touching components/routes is NOT detected.
#   • opt-out is branch-global: ONE `[no-feature-entry]` anywhere in the range's
#     commit subjects/bodies disables the gate for the WHOLE PR range, not just the
#     commit that carries it. (Range-level, like the rest of the heuristic.)
#   • over-fires (false positive): the check is range-level — it does not bind the
#     UI diff to the specific feat commit. A branch mixing a server-only `feat:`
#     with an unrelated UI-touching `fix:` trips the gate even though the feat ships
#     no UX. Fail-safe (errs toward demanding an entry) and recoverable: add the
#     entry, or `[no-feature-entry]` if neither change truly surfaces UX.
#
# Base defaults to origin/main; CI can override via $BASE_REF for non-main bases.
# See .claude/rules/ui-feature-catalog.md.
set -euo pipefail

BASE="${BASE_REF:-origin/main}"
CATALOG_DIR="ui/src/lib/feature-announcements/entries/"
OPT_OUT="[no-feature-entry]"
# User-facing UI surfaces — a feat touching these is presumed to ship UX.
UI_GLOBS=("ui/src/lib/components/" "ui/src/routes/")

# Make sure we actually have the base ref to diff against (CI shallow clones).
# scripts/check.sh sets SHEPHERD_CHECK_NO_FETCH: it runs offline and writes only the worktree.
[ -n "${SHEPHERD_CHECK_NO_FETCH:-}" ] || git fetch --quiet origin main 2>/dev/null || true

# Fail CLOSED if the base can't be resolved. Every git call below swallows errors
# (|| true), so an unresolvable ${BASE} would otherwise yield zero feat commits and
# wave the WHOLE PR through on a silent vacuous pass — defeating the gate. Demand
# the ref instead. (rev-parse reads local refs, so this still passes offline once
# origin/main has ever been fetched; it only bites a genuinely base-less checkout.)
if ! git rev-parse --verify --quiet "${BASE}^{commit}" >/dev/null 2>&1; then
  echo "✗ feature catalog: base ref '${BASE}' could not be resolved — refusing a vacuous pass." >&2
  echo "  Fetch it first (e.g. \`git fetch origin main\`), or set \$BASE_REF to a local base." >&2
  exit 1
fi

# `base..HEAD` = commits introduced by this branch; `base...HEAD` (diff) =
# changes vs the merge-base, so unrelated main churn never counts.
feat_commits="$(git log --format='%s' "${BASE}..HEAD" 2>/dev/null | grep -E '^feat(\(.*\))?!?:' || true)"
if [ -z "$feat_commits" ]; then
  echo "✓ feature catalog: no feat(...) commits relative to ${BASE} — nothing to check"
  exit 0
fi

# Loud escape hatch: any commit subject/body in range carrying the opt-out token
# skips the check — but says exactly what it skipped and why (no silent bypass).
optout="$(git log --format='%s%n%b' "${BASE}..HEAD" 2>/dev/null | grep -F "$OPT_OUT" || true)"
if [ -n "$optout" ]; then
  echo "⚠ feature catalog: SKIPPED via ${OPT_OUT} opt-out token."
  echo "  One opt-out token in the range disables this gate for the WHOLE PR range —"
  echo "  ALL feat commit(s) below are treated as non-surfacing (no catalog entry expected):"
  echo "$feat_commits" | sed 's/^/    • /' >&2
  echo "  If ANY of these actually ships user-facing UX, drop the token and add a catalog entry." >&2
  exit 0
fi

# Did the diff touch a user-facing UI surface?
changed="$(git diff --name-only "${BASE}...HEAD" 2>/dev/null || true)"
ui_touched=""
while IFS= read -r f; do
  [ -z "$f" ] && continue
  for g in "${UI_GLOBS[@]}"; do
    case "$f" in "$g"*) ui_touched="yes"; break 2;; esac
  done
done <<EOF
$changed
EOF

if [ -z "$ui_touched" ]; then
  echo "✓ feature catalog: feat commit(s) present but no user-facing UI changed (${UI_GLOBS[*]}) — nothing to register"
  exit 0
fi

# UI changed under a feat — a catalog fragment must have been touched too.
catalog_touched=""
while IFS= read -r f; do
  [ -z "$f" ] && continue
  case "$f" in "$CATALOG_DIR"*.ts) catalog_touched="yes"; break;; esac
done <<EOF
$changed
EOF

if [ -n "$catalog_touched" ]; then
  echo "✓ feature catalog: feat + user-facing UI change registered in ${CATALOG_DIR}"
  exit 0
fi

cat >&2 <<MSG
✗ feature catalog: a feat(...) commit touches user-facing UI but does NOT modify
  ${CATALOG_DIR}.

  feat commit(s) in range:
$(echo "$feat_commits" | sed 's/^/    • /')

  Every shipped user-facing feature adds ONE entry to the catalog in the SAME PR
  (id, sinceVersion, titleKey/bodyKey in EN+DE, optional targetId). It drives the
  What's-New drawer + first-view coachmarks. See .claude/rules/ui-feature-catalog.md.

  Fix: add one FeatureAnnouncement fragment to ${CATALOG_DIR}
  Or, if this feat ships no user-facing UX (server-only / internal / mislabeled),
  opt out by putting ${OPT_OUT} in a commit subject or the PR body.
MSG
exit 1
