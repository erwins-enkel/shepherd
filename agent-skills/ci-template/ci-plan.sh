#!/usr/bin/env bash
# Decides which steps and suites of the CI workflow this run needs. Prints, for $GITHUB_OUTPUT:
#
# ci-plan.sh <required job name>...
#   static=run|skip   lint, type checks and other static checks
#   tests=run|skip    tests, build and dependency scan
#   tree=<git tree>   only when tests run: the tree under test, recorded once they passed
#
# - Pull request into $DEFAULT_BRANCH: tests are skipped when only documentation changed.
# - Push to $DEFAULT_BRANCH: everything is skipped when the merged pull request's own run already
#   passed on exactly this git tree. That run recorded it as an artifact named `tested-tree-<tree>`.
# - Nightly run (`schedule`): everything is skipped when this tree already passed in full, in a run
#   on the default branch or in the merged pull request's run. One skipped job makes a run not full.
#
# ci-plan.sh --gate <gate job> <excluded glob>...
#   decision=run|skip  the expensive suite behind that gate job
#   record=<name>      the artifact that the gate job uploads once the suite passed on these inputs
#
# The suite's inputs are all files that no glob excludes, so a new file runs it. This script and the
# workflow file always count. `*` stops at a slash, `**` doesn't.
# - Pull request: skipped when it targets $DEFAULT_BRANCH and the inputs are the same as there, or
#   when a run on the default branch or of this pull request's branch already passed on them.
# - Push to $DEFAULT_BRANCH: skipped when a run on the default branch or the merged pull request's
#   own run already passed on them.
# - Nightly run: never skipped.
#
# Every error, doubt or other event runs everything (exit 0, reason in the job summary).
#
# A pull request run takes its workflow from the merge of head and base, so on the default branch it
# counts as proof only when the head branch belongs to this repository and never had a pull request
# into another base.
#
# Needs `jq`, DEFAULT_BRANCH and, except for the first form on a pull request, `gh` with GH_TOKEN
# (contents, actions, pull-requests: read). The checkout needs a depth of 2.
# Copied from Shepherd's tested CI template: keep it unchanged.
# shellcheck disable=SC2016 # the jq programs use their own $variables
set -uo pipefail

# Neither the tree nor a suite's inputs pin the runner image or the service images, so an old pass
# proves less.
MAX_AGE_DAYS=7

say() {
  echo "ci-plan: $1" >&2
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then echo "$1" >>"$GITHUB_STEP_SUMMARY"; fi
}

everything() {
  say "Everything runs: $1."
  echo static=run
  echo tests=run
  if tree=$(git rev-parse --verify --quiet 'HEAD^{tree}'); then echo "tree=$tree"; fi
  exit 0
}

# ── Pull request: documentation only? ──

# A pull request can be retargeted, and its checks stay green without a new run. So a comparison with
# the base counts only when that is $DEFAULT_BRANCH.
into_default_branch() {
  [[ -n "${DEFAULT_BRANCH:-}" && "${GITHUB_BASE_REF:-}" == "$DEFAULT_BRANCH" ]]
}

plan_pull_request() {
  local files file
  into_default_branch || everything "the pull request doesn't target the default branch"
  git rev-parse --verify --quiet 'HEAD^2' >/dev/null || everything "HEAD is not a merge commit with its parents"
  # --no-renames: a moved file counts at its old path too. quotePath: odd names stay unquoted.
  files=$(git -c core.quotePath=false diff --name-only --no-renames 'HEAD^1' HEAD) ||
    everything "the changed files can't be read"
  [[ -n "$files" ]] || everything "no file changed"
  while IFS= read -r file; do
    case $file in
      docs/*.md) ;; # also in subdirectories
      */*) everything "\`$file\` is not documentation" ;;
      *.md) ;;
      *) everything "\`$file\` is not documentation" ;;
    esac
  done <<<"$files"
  say "Only documentation changed: the tests are skipped."
  echo static=run
  echo tests=skip
  exit 0
}

# ── What GitHub knows ──
# These functions return 1 with the cause in $reason when there is no proof.

reason=""
no() {
  reason=$1
  return 1
}

# query <path> <jq arguments>...: every page of a GET as one array of pages, through jq.
query() {
  local path=$1
  shift
  gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/$path" | jq -r "$@"
}

# Sets $workflow, the path of the running workflow file.
workflow_file() {
  # owner/repo/.github/workflows/<file>@<ref>
  workflow=${GITHUB_WORKFLOW_REF:-}
  workflow=${workflow%%@*}
  workflow=${workflow#*/*/}
  [[ -n "$workflow" ]] || no "GITHUB_WORKFLOW_REF is not set"
}

on_default_branch() {
  [[ -n "${GITHUB_REPOSITORY:-}" && -n "${GITHUB_SHA:-}" && -n "${DEFAULT_BRANCH:-}" ]] ||
    no "GITHUB_REPOSITORY, GITHUB_SHA or DEFAULT_BRANCH is not set" || return
  [[ "${GITHUB_REF:-}" == "refs/heads/$DEFAULT_BRANCH" ]] || no "this is not a run on $DEFAULT_BRANCH"
}

# Sets $number, $head_sha and $head_ref of the pull request that $GITHUB_SHA merged.
merged_pull_request() {
  local pr head_query siblings sibling kept
  pr=$(query "commits/$GITHUB_SHA/pulls?per_page=100" \
    --arg sha "$GITHUB_SHA" --arg base "$DEFAULT_BRANCH" --arg repo "$GITHUB_REPOSITORY" '
      [.[][] | select(.merge_commit_sha == $sha and .merged_at != null and .base.ref == $base
        and .head.repo.full_name == $repo)]
      | if length == 1 then .[0] | "\(.number) \(.head.sha) \(.head.ref)" else empty end') ||
    no "the pull request of $GITHUB_SHA can't be read" || return
  [[ -n "$pr" ]] || no "$GITHUB_SHA is not the merge of exactly one pull request of this repository" || return
  read -r number head_sha head_ref <<<"$pr"

  head_query=$(jq -rn --arg head "${GITHUB_REPOSITORY%%/*}:$head_ref" '$head | @uri') ||
    no "the branch name $head_ref can't be encoded" || return
  siblings=$(query "pulls?state=all&head=$head_query&per_page=100" \
    --arg ref "$head_ref" --arg base "$DEFAULT_BRANCH" --argjson number "$number" '
      add | if any(.[]; .number == $number) and all(.[]; .head.ref == $ref and .base.ref == $base)
        then .[].number else empty end') ||
    no "the pull requests from $head_ref can't be read" || return
  [[ -n "$siblings" ]] || no "a pull request from $head_ref targets another branch" || return
  for sibling in $siblings; do
    kept=$(query "issues/$sibling/timeline?per_page=100" '
      add | length > 0 and all(.[]; .event | test("^(base_ref_changed|automatic_base_change_.*)$") | not)') ||
      no "the timeline of #$sibling can't be read" || return
    [[ "$kept" == true ]] || no "the base of #$sibling was changed" || return
  done
}

# find_run <tree> <head sha> <head branch> <full: true|false> <event>...
# Sets $run to a successful run of this workflow that recorded the tree and in which every job in
# $jobs succeeded. With full=true, every other job must have succeeded too, not been skipped.
find_run() {
  local tree=$1 sha=$2 ref=$3 full=$4 events runs id recorded passed
  shift 4
  events=$(jq -cn '$ARGS.positional' --args "$@") || no "the events $* can't be encoded" || return
  # `conclusion` covers the whole run, so a job missing from the arguments can't hide a failure.
  runs=$(query "actions/workflows/${workflow##*/}/runs?head_sha=$sha&per_page=100" \
    --arg sha "$sha" --arg ref "$ref" --arg repo "$GITHUB_REPOSITORY" --argjson days "$MAX_AGE_DAYS" \
    --argjson events "$events" '
      .[].workflow_runs[]
      | select((.event | IN($events[])) and .head_sha == $sha and .head_branch == $ref
          and .head_repository.full_name == $repo and .conclusion == "success")
      | select((.created_at | fromdateiso8601) >= now - $days * 86400)
      | .id') || no "the CI runs of $sha can't be read" || return
  for id in $runs; do
    recorded=$(query "actions/runs/$id/artifacts?name=tested-tree-$tree&per_page=100" \
      --arg name "tested-tree-$tree" 'any(.[].artifacts[]; .name == $name and .expired == false)') ||
      no "the artifacts of run $id can't be read" || return
    [[ "$recorded" == true ]] || continue
    passed=$(query "actions/runs/$id/jobs?filter=latest&per_page=100" --argjson full "$full" '
      [.[].jobs[]] as $all | $ARGS.positional
      | all(. as $name | [$all[] | select(.name == $name) | .conclusion] == ["success"])
        and (($full | not) or all($all[]; .conclusion == "success"))' \
      --args "${jobs[@]}") || no "the jobs of run $id can't be read" || return
    [[ "$passed" == true ]] || continue
    run=$id
    return
  done
  no "no run of $sha from the last $MAX_AGE_DAYS days passed on tree \`$tree\` (in full: $full)"
}

# suite_passed <gate job> <record> <pull request branch or ''> <its only accepted commit or ''>
# Sets $run to a run in which the gate job succeeded after the suite passed on the recorded inputs.
suite_passed() {
  local gate=$1 record=$2 ref=$3 sha=$4 runs id trusted passed
  runs=$(query "actions/artifacts?name=$record&per_page=100" --arg name "$record" '
      [.[].artifacts[] | select(.name == $name and .expired == false) | .workflow_run.id] | unique[]') ||
    no "the records of these inputs can't be read" || return
  for id in $runs; do
    trusted=$(query "actions/runs/$id" --arg workflow "$workflow" --arg repo "$GITHUB_REPOSITORY" \
      --arg base "$DEFAULT_BRANCH" --arg ref "$ref" --arg sha "$sha" --argjson days "$MAX_AGE_DAYS" '
        .[0] | .path == $workflow and .head_repository.full_name == $repo
          and (.created_at | fromdateiso8601) >= now - $days * 86400
          and (((.event | IN("push", "schedule", "workflow_dispatch")) and .head_branch == $base)
            or (.event == "pull_request" and $ref != "" and .head_branch == $ref
              and ($sha == "" or .head_sha == $sha)))') || no "run $id can't be read" || return
    [[ "$trusted" == true ]] || continue
    passed=$(query "actions/runs/$id/jobs?filter=latest&per_page=100" --arg gate "$gate" '
      [.[].jobs[] | select(.name == $gate) | .conclusion] == ["success"]') ||
      no "the jobs of run $id can't be read" || return
    [[ "$passed" == true ]] || continue
    run=$id
    return
  done
  no "no accepted run from the last $MAX_AGE_DAYS days passed on these inputs"
}

run_link() {
  echo "[run $run](${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/actions/runs/$run)"
}

# ── Default branch: did this tree already pass? ──

# plan_default_branch <nightly: true|false>
plan_default_branch() {
  local nightly=$1 tree
  { on_default_branch && workflow_file; } || everything "$reason"
  ((${#jobs[@]})) || everything "no job names given"
  tree=$(git rev-parse --verify --quiet "$GITHUB_SHA^{tree}") || everything "the tree of $GITHUB_SHA can't be read"
  if [[ "$nightly" != true ]] ||
    ! find_run "$tree" "$GITHUB_SHA" "$DEFAULT_BRANCH" true push schedule workflow_dispatch; then
    { merged_pull_request && find_run "$tree" "$head_sha" "$head_ref" "$nightly" pull_request; } ||
      everything "$reason"
  fi
  say "Everything is skipped: $(run_link) already passed on tree \`$tree\`."
  echo static=skip
  echo tests=skip
  exit 0
}

# ── One expensive suite ──

# inputs_hash <commit> <excluded glob>...
inputs_hash() {
  local commit=$1 empty files own
  shift
  empty=$(git hash-object -t tree /dev/null) || return
  files=$(git diff-tree -r --no-renames --no-abbrev "$empty" "$commit" -- \
    ':(top)' "${@/#/:(top,exclude,glob)}") || return
  [[ -n "$files" ]] || return
  own=$(git rev-parse "$commit:$workflow" "$commit:scripts/ci-plan.sh") || return
  printf '%s\n' "$files" "$own" | git hash-object --stdin
}

plan_suite() {
  local gate=${1:-} record="" hash base
  suite() { # <run|skip> <why>
    say "Suite \`$gate\`: $1, because $2."
    echo "decision=$1"
    if [[ -n "$record" ]]; then echo "record=$record"; fi
    exit 0
  }
  [[ "$gate" =~ ^[A-Za-z0-9_-]+$ ]] || suite run "the name of its gate job is missing or not valid"
  shift
  workflow_file || suite run "$reason"
  hash=$(inputs_hash HEAD "$@") && [[ -n "$hash" ]] || suite run "its inputs can't be read or are empty"
  record="suite-$gate-$hash"

  number="" head_sha="" head_ref=""
  case "${GITHUB_EVENT_NAME:-}" in
    pull_request)
      git rev-parse --verify --quiet 'HEAD^2' >/dev/null || suite run "HEAD is not a merge commit with its parents"
      if into_default_branch && base=$(inputs_hash 'HEAD^1' "$@") && [[ "$base" == "$hash" ]]; then
        suite skip "its inputs are the same as on the base"
      fi
      head_ref=${GITHUB_HEAD_REF:-}
      [[ -n "${GITHUB_REPOSITORY:-}" && -n "${DEFAULT_BRANCH:-}" && -n "$head_ref" ]] ||
        suite run "GITHUB_REPOSITORY, DEFAULT_BRANCH or GITHUB_HEAD_REF is not set"
      ;;
    push)
      on_default_branch || suite run "$reason"
      # Without the pull request, runs on the default branch still count.
      if ! merged_pull_request; then
        say "Suite \`$gate\`: no pull request run counts, because $reason."
        head_sha="" head_ref=""
      fi
      ;;
    *) suite run "the event is '${GITHUB_EVENT_NAME:-}'" ;;
  esac
  [[ -n "${GH_TOKEN:-}" ]] || suite run "its inputs changed and there is no token to look for an earlier pass"
  suite_passed "$gate" "$record" "$head_ref" "$head_sha" || suite run "$reason"
  suite skip "$(run_link) already passed on the same inputs"
}

if [[ "${1:-}" == --gate ]]; then
  shift
  plan_suite "$@"
fi
jobs=("$@")
case "${GITHUB_EVENT_NAME:-}" in
  pull_request) plan_pull_request ;;
  push) plan_default_branch false ;;
  schedule) plan_default_branch true ;;
  *) everything "the event is '${GITHUB_EVENT_NAME:-}'" ;;
esac
