#!/bin/sh
# `git` inside a task session's membrane (bound at <MEMBRANE_TOOL_BIN>/git, see src/sandbox.ts).
# The shared .git/config is read-only there, so git fails even a `git config <key> <value>` that
# changes nothing. husky's install does exactly that, then gives up without creating its hooks and
# still exits 0. Such a write succeeds here without touching the file; every other call, a write of
# a different value included, goes to the real git unchanged.

# `_gcs_` names: assigning to a name the caller exported would change what the real git inherits.
_gcs_real=
_gcs_ifs=$IFS
IFS=:
set -f
for _gcs_dir in $PATH; do
  if [ -x "$_gcs_dir/git" ] && [ ! -d "$_gcs_dir/git" ] && ! [ "$_gcs_dir/git" -ef "$0" ]; then
    _gcs_real=$_gcs_dir/git
    break
  fi
done
set +f
IFS=$_gcs_ifs
if [ -z "$_gcs_real" ]; then
  echo "git: no git found on PATH" >&2
  exit 127
fi

if [ "$#" -eq 3 ] && [ "$1" = config ]; then
  _gcs_nl='
'
  case $2 in
    -*) ;;
    *.*)
      case $3 in
        *"$_gcs_nl"*) ;; # indistinguishable from several values: let git decide
        *)
          # --get-all prints one line per value, so a multi-valued key never matches. The trailing
          # `.` keeps the final newlines, which the substitution would strip (a last empty value).
          _gcs_current=$("$_gcs_real" config --local --get-all "$2" 2>/dev/null && echo .)
          [ "$_gcs_current" = "$3$_gcs_nl." ] && exit 0
          ;;
      esac
      ;;
  esac
fi
exec "$_gcs_real" "$@"
