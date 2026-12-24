#!/bin/sh
# `gh` inside a task session's membrane (bound at <MEMBRANE_TOOL_BIN>/gh, see src/sandbox.ts).
# gh holds one token per host, and the session's covers only its own repo. When a call names a repo
# shared with the session (src/shared-repos.ts), this runs the real gh with that repo's read-only
# token; every other call goes through unchanged. A wrong guess can only make GitHub refuse the call.

# `_ghs_` names: assigning to a name the caller exported would change what the real gh inherits.
_ghs_real=${0%/*}/.gh-real

# Set _ghs_token when $1 (a slug, a github.com URL or an API path) names a shared repo.
_ghs_match() {
  _ghs_slug=$1
  _ghs_slug=${_ghs_slug#https://}
  _ghs_slug=${_ghs_slug#api.github.com/}
  _ghs_slug=${_ghs_slug#github.com/}
  _ghs_slug=${_ghs_slug#git@github.com:}
  _ghs_slug=${_ghs_slug#/}
  _ghs_slug=${_ghs_slug#repos/}
  _ghs_owner=${_ghs_slug%%/*}
  [ "$_ghs_owner" != "$_ghs_slug" ] || return 1
  _ghs_name=${_ghs_slug#*/}
  _ghs_name=${_ghs_name%%[/?#]*}
  _ghs_name=${_ghs_name%.git}
  case $_ghs_owner$_ghs_name in
    *[!A-Za-z0-9._-]*) return 1 ;;
  esac
  _ghs_file=$SHEPHERD_SHARED_REPOS_DIR/tokens/$(printf '%s@%s' "$_ghs_owner" "$_ghs_name" | tr 'A-Z' 'a-z')
  [ -f "$_ghs_file" ] && _ghs_token=$(cat "$_ghs_file")
}

# The repo an explicit -R/--repo names, else GH_REPO.
_ghs_explicit() {
  _ghs_repo=${GH_REPO:-}
  while [ "$#" -gt 0 ]; do
    case $1 in
      --) break ;;
      -R | --repo) _ghs_repo=${2:-} ;;
      --repo=*) _ghs_repo=${1#--repo=} ;;
      -R?*) _ghs_repo=${1#-R} ;;
    esac
    shift
  done
}

# No explicit repo: the operand of a read. Only reads, so a URL in a --body never counts.
_ghs_operand() {
  _ghs_cmd=${1:-} _ghs_sub=${2:-}
  for _ghs_arg in "$@"; do
    case $_ghs_cmd:$_ghs_arg in
      api:repos/* | api:/repos/* | api:https://api.github.com/repos/*)
        _ghs_match "$_ghs_arg"
        return
        ;;
    esac
    case $_ghs_cmd:$_ghs_sub in
      repo:view | repo:clone)
        case $_ghs_arg in
          -*) ;;
          */*) _ghs_match "$_ghs_arg" && return ;;
        esac
        ;;
      pr:view | pr:diff | pr:checks | issue:view | release:view)
        case $_ghs_arg in
          https://github.com/*) _ghs_match "$_ghs_arg" && return ;;
        esac
        ;;
    esac
  done
}

_ghs_token=
if [ -n "${SHEPHERD_SHARED_REPOS_DIR:-}" ] && [ -z "${GH_TOKEN:-}" ]; then
  _ghs_explicit "$@"
  if [ -n "$_ghs_repo" ]; then _ghs_match "$_ghs_repo"; else _ghs_operand "$@"; fi
fi
if [ -n "$_ghs_token" ]; then
  GH_TOKEN=$_ghs_token exec "$_ghs_real" "$@"
fi
exec "$_ghs_real" "$@"
