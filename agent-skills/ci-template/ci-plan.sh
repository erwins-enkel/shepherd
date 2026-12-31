#!/usr/bin/env bash
# Decides which steps of the CI job this run needs. Prints, for $GITHUB_OUTPUT:
#   static=run|skip   lint, type checks and other static checks
#   tests=run|skip    tests, build and dependency scan
#   tree=<git tree>   only when tests run: the tree under test, recorded once they passed
# Usage: ci-plan.sh <required job name>...
#
# - Pull request: tests are skipped when only documentation changed.
# - Push to $DEFAULT_BRANCH: everything is skipped when the merged pull request's own run already
#   passed on exactly this git tree. That run recorded it as an artifact named `tested-tree-<tree>`.
# - Every error, doubt or other event runs everything (exit 0, reason in the job summary).
#
# A pull request run takes its workflow from the merge of head and base, so it counts as proof only
# when the head branch belongs to this repository and never had a pull request into another base.
#
# Needs on push: `gh` with GH_TOKEN (contents, actions, pull-requests: read), `jq`, DEFAULT_BRANCH.
# The checkout needs a depth of 2.
# Copied from Shepherd's tested CI template: keep it unchanged.
# shellcheck disable=SC2016 # the jq programs use their own $variables
set -uo pipefail

# The tree doesn't pin the runner image or the service images, so an old pass proves less.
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

plan_pull_request() {
  local files file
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

# ── Push: did the merged pull request already pass on this tree? ──

# query <path> <jq arguments>...: every page of a GET as one array of pages, through jq.
query() {
  local path=$1
  shift
  gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/$path" | jq -r "$@"
}

plan_push() {
  local tree pr number head_sha head_ref head_query siblings sibling kept workflow runs id recorded passed
  [[ -n "${GITHUB_REPOSITORY:-}" && -n "${GITHUB_SHA:-}" && -n "${DEFAULT_BRANCH:-}" ]] ||
    everything "GITHUB_REPOSITORY, GITHUB_SHA or DEFAULT_BRANCH is not set"
  [[ "${GITHUB_REF:-}" == "refs/heads/$DEFAULT_BRANCH" ]] || everything "this is not a push to $DEFAULT_BRANCH"
  ((${#jobs[@]})) || everything "no job names given"
  # owner/repo/.github/workflows/<file>@<ref>
  workflow=${GITHUB_WORKFLOW_REF:-}
  workflow=${workflow%%@*}
  workflow=${workflow##*/}
  [[ -n "$workflow" ]] || everything "GITHUB_WORKFLOW_REF is not set"
  tree=$(git rev-parse --verify --quiet "$GITHUB_SHA^{tree}") || everything "the tree of $GITHUB_SHA can't be read"

  pr=$(query "commits/$GITHUB_SHA/pulls?per_page=100" \
    --arg sha "$GITHUB_SHA" --arg base "$DEFAULT_BRANCH" --arg repo "$GITHUB_REPOSITORY" '
      [.[][] | select(.merge_commit_sha == $sha and .merged_at != null and .base.ref == $base
        and .head.repo.full_name == $repo)]
      | if length == 1 then .[0] | "\(.number) \(.head.sha) \(.head.ref)" else empty end') ||
    everything "the pull request of $GITHUB_SHA can't be read"
  [[ -n "$pr" ]] || everything "$GITHUB_SHA is not the merge of exactly one pull request of this repository"
  read -r number head_sha head_ref <<<"$pr"

  head_query=$(jq -rn --arg head "${GITHUB_REPOSITORY%%/*}:$head_ref" '$head | @uri') ||
    everything "the branch name $head_ref can't be encoded"
  siblings=$(query "pulls?state=all&head=$head_query&per_page=100" \
    --arg ref "$head_ref" --arg base "$DEFAULT_BRANCH" --argjson number "$number" '
      add | if any(.[]; .number == $number) and all(.[]; .head.ref == $ref and .base.ref == $base)
        then .[].number else empty end') ||
    everything "the pull requests from $head_ref can't be read"
  [[ -n "$siblings" ]] || everything "a pull request from $head_ref targets another branch"
  for sibling in $siblings; do
    kept=$(query "issues/$sibling/timeline?per_page=100" '
      add | length > 0 and all(.[]; .event | test("^(base_ref_changed|automatic_base_change_.*)$") | not)') ||
      everything "the timeline of #$sibling can't be read"
    [[ "$kept" == true ]] || everything "the base of #$sibling was changed"
  done

  # `conclusion` covers the whole run, so a job missing from the arguments can't hide a failure.
  runs=$(query "actions/workflows/$workflow/runs?head_sha=$head_sha&event=pull_request&per_page=100" \
    --arg sha "$head_sha" --arg ref "$head_ref" --arg repo "$GITHUB_REPOSITORY" --argjson days "$MAX_AGE_DAYS" '
      .[].workflow_runs[]
      | select(.event == "pull_request" and .head_sha == $sha and .head_branch == $ref
          and .head_repository.full_name == $repo and .conclusion == "success")
      | select((.created_at | fromdateiso8601) >= now - $days * 86400)
      | .id') || everything "the CI runs of #$number can't be read"
  for id in $runs; do
    recorded=$(query "actions/runs/$id/artifacts?name=tested-tree-$tree&per_page=100" \
      --arg name "tested-tree-$tree" 'any(.[].artifacts[]; .name == $name and .expired == false)') ||
      everything "the artifacts of run $id can't be read"
    [[ "$recorded" == true ]] || continue
    passed=$(query "actions/runs/$id/jobs?filter=latest&per_page=100" '
      [.[].jobs[]] as $all | $ARGS.positional
      | all(. as $name | [$all[] | select(.name == $name) | .conclusion] == ["success"])' \
      --args "${jobs[@]}") || everything "the jobs of run $id can't be read"
    [[ "$passed" == true ]] || continue
    say "Everything is skipped: [run $id](${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/actions/runs/$id) of #$number already passed on tree \`$tree\`."
    echo static=skip
    echo tests=skip
    exit 0
  done
  everything "no run of #$number from the last $MAX_AGE_DAYS days passed on tree \`$tree\`"
}

jobs=("$@")
case "${GITHUB_EVENT_NAME:-}" in
  pull_request) plan_pull_request ;;
  push) plan_push ;;
  *) everything "the event is '${GITHUB_EVENT_NAME:-}'" ;;
esac
