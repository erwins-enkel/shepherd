## CI cost rules

GitHub bills every job as at least one full minute, and a skipped job counts as passed.

- Add checks and tests as steps of the `quality` job in `.github/workflows/ci.yml`. Never give that
  job an `if` or `needs`. Static steps keep `if: steps.plan.outputs.static != 'skip'`, tests keep
  `if: steps.plan.outputs.tests != 'skip'`.
- Give a suite its own job only when it takes more than 5 minutes or needs another operating system.
  Below that, the extra setup and gate cost more than they save. Use the `#suite#` lines in
  `ci.yml`: the suite may be skipped, its gate always runs, and only the gate is a required check.
- Shard a suite only above 10 minutes, as a matrix in the suite's job. The gate stays the same.
- The `#suite#` lines skip a suite (browser, mobile, container image, second system) when its inputs did
  not change or already passed. All files are inputs, except those listed after
  `ci-plan.sh --gate <name>`. List there only what can't change the suite's result, never what it needs,
  so that a new file runs it.
- The nightly run in the same lines runs everything, unless that tree already passed with no job skipped.
  Keep it. A job that `ci.yml` skips on purpose, such as a deployment, makes every night a full run:
  put it into its own workflow.
- Every job has `timeout-minutes` and the fewest permissions. Jobs with secrets or deployments run on
  `ubuntu-latest`, never on `vars.TEST_RUNNER`, and never for pull request code.
- A run on the default branch that skips everything saves no dependency cache, and pull requests share
  caches only through the default branch. So the first run of a new pull request may install from
  scratch, mostly after a lockfile change. This is accepted: do not run the install step on skipped runs.
- `scripts/ci-plan.sh` is copied from Shepherd. Do not edit it.
