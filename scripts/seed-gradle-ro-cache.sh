#!/usr/bin/env bash
# Fill the shared, read-only Gradle dependency cache that sandboxed sessions with the Android SDK
# switch start from (GRADLE_RO_DEP_CACHE). Run it by hand, on the host:
#
#   scripts/seed-gradle-ro-cache.sh [gradle-user-home]      default: $GRADLE_USER_HOME or ~/.gradle
#
# Every run writes a new generation and then points `current` at it, so running sessions keep the
# one they started with. The two newest generations stay.
set -euo pipefail

source_home="$(realpath -- "${1:-${GRADLE_USER_HOME:-$HOME/.gradle}}")"
state="$(dirname -- "${SHEPHERD_DB:-$HOME/.shepherd/shepherd.db}")"
mkdir -p -- "$state"
state="$(realpath -- "$state")"
modules="$source_home/caches/modules-2"
target="$state/gradle-ro-cache"

# A session's own Gradle home holds whatever that session put there.
case "$source_home/" in
  "$state/android/"*)
    echo "refusing to seed from a sandboxed session's Gradle home: $source_home" >&2
    exit 1
    ;;
esac
if [ ! -d "$modules" ]; then
  echo "no dependency cache at $modules: build a project with this Gradle home first" >&2
  exit 1
fi

mkdir -p -- "$target"
chmod 700 -- "$target"
exec 9>"$target/.lock"
flock -n 9 || { echo "another seed is running" >&2; exit 1; }
# Left by a run that did not finish.
rm -rf -- "$target"/.new-*

new="$target/.new-$$"
mkdir -- "$new"
trap 'rm -rf -- "$new"' EXIT
cp -a --reflink=auto -- "$modules" "$new/modules-2"
find "$new/modules-2" \( -name '*.lock' -o -name gc.properties \) -type f -delete

generation="gen-$(date -u +%Y%m%dT%H%M%S%N)"
mv -- "$new" "$target/$generation"
ln -s -- "$generation" "$target/.current-$$"
mv -T -- "$target/.current-$$" "$target/current"

find "$target" -mindepth 1 -maxdepth 1 -type d -name 'gen-*' -printf '%f\n' | sort -r | tail -n +3 |
  while IFS= read -r old; do rm -rf -- "${target:?}/$old"; done
echo "seeded $target/$generation from $modules ($(du -sh -- "$target/$generation" | cut -f1))"
