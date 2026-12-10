# Plan-gate reviewer: cost vs value — measuring before changing

Measure-first input for the harness-unhobbling work. Anthropic's
[Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/) (2026-12-08) says
that on Opus 5+ intermediate review steps mostly add cost, and a single completion check on the
finished work does the job. Shepherd already has that completion check: the PR critic. This report
asks what the **plan-gate adversarial reviewer** (`src/plan-gate.ts` → `PlanGateService`) costs and
what it changes, so the operator can decide whether to keep it, trim it or make it opt-in. Nothing
in the harness has changed yet.

Every table under **Results** is printed by `bun run scripts/usage-report.ts --plan-gate-review --md`
(logic: [`scripts/usage-plan-gate-review.ts`](../../scripts/usage-plan-gate-review.ts)), run against
the live DB on 2026-12-09. The materiality section comes from a one-off classification of the events
that script dumps (`--dump-reworks`), described below. Cost is the **relative** per-Mtok proxy from
`src/pricing.ts` (`weightedUnits`), never dollars. Only ratios matter. All figures are aggregates
over every repo Shepherd runs; no per-session rows, other repos' names or plan text appear here.

## Sample and method

- **Window:** everything still retained. `reviewer_spawns` keeps 90 days, so 2026-09-10 → 2026-12-09:
  3,546 gates and 4,018 verdict runs. Reviewers ran on Opus 5 / 5.5 at `medium` effort (Sep–Oct)
  and `high` effort (from October; the only setting since November).
- **Gate:** a task session with at least one plan-gate reviewer run. Verdict runs are `approved` and
  `rework`. Error runs are counted on their own and never count as a round.
- **Cost:** reviewer runs are priced from their own token columns. Task cost is `session_usage`
  (the task session's current transcript). The planner's revision turn (the work between a rework
  steer and the agent's next `end_turn`) is read from the task transcript.
- **Cohorts:** merged tasks split into ungated, gated with the first draft approved, and gated with
  rework. Every indicator comes from `buildDeliveryMetrics` (`src/delivery-metrics.ts`), so the
  definitions are the Delivery lens's own.
- **Rework events:** one per `rework` verdict. The plan before and after comes from the plan text in
  two consecutive reviewer prompts. Planners often revise the plan with `sed` or Python, so replaying
  `Write`/`Edit` calls would miss changes. `plan_gates` and `plan_revisions` rows are deleted on
  archive and are not used.
- **Transcript coverage:** reviewer transcripts survive about 30 days. The 174 events with findings
  and both plan versions are **every** rework verdict from 2026-11-10 to 2026-12-09 (1,175 gates, all
  on high effort), not a sample within that month.
- **Materiality:** seven subagents (Opus 5.5) labelled each finding with a fixed rubric:
  - `material`: adopting it changed what gets built or how a real risk is handled.
  - `minor`: wording, clarity, criteria phrasing or test-command detail.
  - `process`: plan-format compliance only.
  - `not_adopted`: the plan didn't change on that point.

  An event counts as a material change when at least one of its findings is `material`. The session
  agent then labelled 20 random events blind. It agreed with the subagents on 19 of 20 events and 20
  of 22 findings. Both sides are model judgements; there is no human ground truth.

## Results

### Gates and rounds

| Gates | Verdict runs | Runs/gate | Error runs | 1 round | 2 rounds | 3 rounds | 4+ rounds | Reworked    |
| ----- | ------------ | --------- | ---------- | ------- | -------- | -------- | --------- | ----------- |
| 3546  | 4018         | 1.13      | 11         | 3104    | 414      | 20       | 6         | 438 (12.4%) |

### Reviewer cost and latency

| Units/run (mean) | Units/run (p50) | Units/gate | Re-review share | Reviewer ÷ task (Σ) | Critic units/task | Latency p50 | Latency p90 |
| ---------------- | --------------- | ---------- | --------------- | ------------------- | ----------------- | ----------- | ----------- |
| 0.403            | 0.326           | 0.457      | 10.6%           | 8.1% (n=3476)       | 1.642             | 52s         | 1.9m        |

### By reviewer effort

| Reviewer effort | Verdict runs | Units/run | Rework rate |
| --------------- | ------------ | --------- | ----------- |
| high            | 2155         | 0.527     | 13.1%       |
| medium          | 1856         | 0.253     | 10.1%       |
| default         | 7            | 1.785     | 28.6%       |

### By month

| Month (UTC) | Gates | Reworked | Units/gate |
| ----------- | ----- | -------- | ---------- |
| 2026-09     | 239   | 14.6%    | 0.530      |
| 2026-10     | 1893  | 10.6%    | 0.315      |
| 2026-11     | 1181  | 13.7%    | 0.642      |
| 2026-12     | 233   | 17.6%    | 0.605      |

### Merged tasks by gate cohort — all repos

| Cohort                      | Merged | Critic first-pass | Critic rounds (mean) | First-push green | Plan drift     | Lead time (median) | Task units (median) |
| --------------------------- | ------ | ----------------- | -------------------- | ---------------- | -------------- | ------------------ | ------------------- |
| ungated                     | 177    | 50.4% (n=141)     | 1.82 (n=141)         | 87.3% (n=150)    | —              | 46.5m              | 2.928               |
| gated, first draft approved | 1934   | 71.7% (n=1904)    | 1.48 (n=1904)        | 84.6% (n=1922)   | 68.2% (n=1903) | 37.0m              | 3.576               |
| gated, reworked             | 317    | 45.9% (n=314)     | 2.00 (n=314)         | 80.3% (n=314)    | 85.0% (n=313)  | 58.1m              | 6.274               |

### Merged tasks by gate cohort — repos with both ungated and gated tasks

| Cohort                      | Merged | Critic first-pass | Critic rounds (mean) | First-push green | Plan drift     | Lead time (median) | Task units (median) |
| --------------------------- | ------ | ----------------- | -------------------- | ---------------- | -------------- | ------------------ | ------------------- |
| ungated                     | 148    | 48.5% (n=136)     | 1.83 (n=136)         | 86.9% (n=145)    | —              | 55.4m              | 3.219               |
| gated, first draft approved | 1832   | 71.2% (n=1805)    | 1.49 (n=1805)        | 84.0% (n=1823)   | 69.3% (n=1804) | 37.7m              | 3.630               |
| gated, reworked             | 305    | 46.4% (n=302)     | 1.99 (n=302)         | 79.8% (n=302)    | 85.1% (n=302)  | 1.0h               | 6.274               |

The critic only measures plan drift against an approved plan, so ungated tasks have none.

### Rework rounds (from transcripts)

| Reworked gates | Rework events | With findings | Plan before+after | Revision turn found | Findings/event (p50) | Lines +/− (p50) | Plan unchanged | Re-review units (mean) | Revision units (mean) | Revision time (p50) |
| -------------- | ------------- | ------------- | ----------------- | ------------------- | -------------------- | --------------- | -------------- | ---------------------- | --------------------- | ------------------- |
| 438            | 472           | 174           | 174               | 170                 | 1                    | +6 / −4         | 2              | 0.347                  | 0.239                 | 25s                 |

For the fully covered month alone (`--since 2026-11-10`): 1,175 gates, 160 reworked (13.6%), reviewer
0.561 units/gate = **10.0%** of gated task units, latency p50 1.2m.

## Materiality of rework findings

All 174 rework events from 2026-11-10 to 2026-12-09, with 189 findings in total:

| Label         | Findings | Share |
| ------------- | -------- | ----- |
| `material`    | 169      | 89.4% |
| `minor`       | 11       | 5.8%  |
| `process`     | 6        | 3.2%  |
| `not_adopted` | 3        | 1.6%  |

- **Events:** 158 of 174 (90.8%) changed the plan materially. That's 91.9% in round 1 (147/160) and
  79% in rounds 2+ (11/14). Only 1 finding was judged factually wrong.
- **Gates:** 148 of the month's 1,175 gates (**12.6%**) got at least one material plan change.
  22 gates (1.9%) got a security or risk finding (29 findings).
- **Impact of the material findings:**
  - a bug or a missed requirement: 109
  - a security or data risk: 29
  - test coverage, or a test that would fail or flake: 27
  - approach or scope: 4
- **Typical findings (paraphrased, shepherd repo only):**
  - The plan dropped profiling wrappers that the issue required to keep.
  - A new regex would also have matched ordinary prose.
  - A read of a cached head SHA would have refused fixes the agent had already pushed.
  - Removing a catalog key would have broken an existing test fixture that still used it.

The classifiers flagged one recurring borderline case: findings about a nonexistent symbol or file
path. The rubric counts them as material, but a typecheck would usually have caught them during
implementation.

## What the numbers say

1. **Most reviews are cost only.** 87.6% of gates are approved on the first draft. Those runs change
   nothing, which matches the article: most intermediate reviews add no accuracy.
2. **When the reviewer objects, it is almost always right.** Since #1948 the findings bar is
   soundness, so the median rework carries one finding. 91% of rework events changed what would be
   built, and about 2 in 100 gates got a security catch.
3. **The price:** 0.457 units per gate, 8.1% of gated task units over 90 days and 10.0% in the last
   month on high effort. The revision turns add about 0.6%, and a round takes 52 s at p50. Last month
   that came to about **4.4 units per material plan change**, roughly 0.8 of an average task session.
4. **Re-reviews are cheap.** They are 10.6% of reviewer units; rounds 3 and later are under 1%.
5. **Effort doubles the price.** In October, when both ran side by side, `high` cost 2× `medium` per
   run (0.457 vs 0.225 units) and asked for rework more often (11.9% vs 9.6%). Whether the reworks
   `medium` didn't raise were material is unknown: its transcripts are gone.
6. **The cohort tables can't isolate the reviewer.** Reworked gates are harder tasks: critic
   first-pass 46% vs 72%, and 1.75× the task units. Ungated tasks are only 7% of merged work and a
   different task mix. Read them as direction, not effect size.

## Options

Units saved are a share of gated task units. "Material changes lost" is per 100 gates, at the
last-month rate (13.4 material rework events per 100 gates).

| Option                               | Units saved                                                    | Latency saved                        | Material changes lost / 100 gates                                   | Autopilot effect                                                               |
| ------------------------------------ | -------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **Keep** (status quo)                | 0                                                              | 0                                    | 0                                                                   | Reviewer approval stays the release for autopilot plans                        |
| **Cap at 2 verdict rounds**          | ≈0.1% (rounds 3+ are 0.9% of reviewer units)                   | ~1 min on 0.7% of gates              | ≤0.7 (only 26 gates ever reached round 3)                           | None; the at-cap hold escalates to the operator                                |
| **First draft only** (no re-review)  | ≈0.9% (the 10.6% re-review share)                              | ~1 min on the 12% of reworked gates  | ≈0.9, plus no check that a revision fixed the round-1 findings      | Autopilot releases a revised plan nobody re-read                               |
| **Opt-in reviewer** (off by default) | ≈8.7% (8.1% reviewer + 0.6% revision turns; ≈10.6% last month) | ~1 min per gate (p50)                | ≈12–13, including ~2 security catches                               | Autopilot plans would release with no check unless the reviewer stays on there |
| **Medium effort everywhere**         | ≈3% over 90 days; ≈5% at last month's all-high mix             | ~30 s per run (Oct mean 69 s → 40 s) | Unknown; ≈19% fewer reworks in October (≤2.6 if they were material) | None                                                                           |

## Recommendation (the operator decides)

- **Keep the first-draft review on by default.** It costs about 8–10% of a gated task and
  materially fixes the plan in about 12 of 100 gates, including about 2 security catches. It is also
  autopilot's only plan-level check. Making it opt-in is the only option with real savings, and it
  gives up exactly those catches.
- **Don't cap rounds or drop the re-review.** Each saves 1% or less, and dropping the re-review also
  drops the check that the revision actually addressed the finding.
- **The one lever worth testing is reviewer effort**, which is about half the price on `medium`.
  There's no evidence yet on what `medium` misses. Two ways to get it:
  - **Offline replay (cheaper):** feed shepherd-repo first drafts that `high` reworked through a
    `medium` reviewer, using the existing `eval:plan-gate` harness ([`../eval-harness.md`](../eval-harness.md)),
    and count the material findings it still raises.
  - **Live A/B on effort:** detecting the October rework-rate gap (9.6% vs 11.9%) at 80% power needs
    about 2.8k runs per arm, about 4 months at the current ~1.35k runs/month. Then rerun the
    classification on each arm's `--dump-reworks` output.

## Caveats

- **Material isn't the same as "would have shipped."** Many material findings would have surfaced
  later anyway, as a typecheck, test, CI or critic failure, at a higher price (code already written,
  CI and critic re-runs). This report can't price that counterfactual.
- **Model judgement.** The classifiers and the reviewer are the same model family, which may make the
  labels lenient toward the reviewer. The spot-check is another model judgement, not a human one.
- **Attended vs autopilot.** These can't be told apart: `sessions` rows are pruned at 30 days. In
  attended sessions the operator also reads the plan, so some findings would have been caught there.
- **Transcript window.** Materiality covers only the last 30 days, all on `high` effort.
- **Task units.** They read only each session's current transcript (the same limit as the rest of
  `usage-report.ts`). Revision turns were found for 170 of 174 events.
- **Claude only.** No Codex reviewer runs fall in the window.

## Reproduce

```sh
bun run scripts/usage-report.ts --plan-gate-review --md                         # all retained data
bun run scripts/usage-report.ts --plan-gate-review --since 2026-11-10 --md      # one window
bun run scripts/usage-report.ts --plan-gate-review --dump-reworks <private-path> # events for classification
```

To compare before and after a change, run the same command with `--until <change date>` and with
`--since <change date>`. Compare the reviewer ÷ task share, the reworked rate, the cohort indicators
and the rework-event table. Rerun the classification on `--dump-reworks` output within 30 days of the
change, while the reviewer transcripts still exist. The dump holds plan text and findings from every
repo: the file is created owner-only (0600) and must never be committed.
