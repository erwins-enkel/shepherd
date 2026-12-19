# Research: the `boosters` experiment's merged-PR dip

Issue #4581. The `boosters` prompt experiment (`src/prompt-experiments.ts`) lowered ALL-CAPS
emphasis (NEVER, MUST, ONLY, …) in the spawn directives and in the session's critic and
plan-reviewer prompts. `bun run experiment-report boosters` showed one worrying number: "PRs
merged" was lower in the treatment arm (−5.2pp when the issue was filed, −6.1pp [−13.7, +1.5] on
2026-12-19). Every other metric (cost, critic verdicts, CI, plan-gate rounds, time to PR) was flat.

**Verdict: noise. More exactly, a measurement artifact.** Every PR from an enrolled session in
both arms merged on GitHub, except one control PR that is still open. The gap sits entirely in how
`delivery_facts.mergedAt` is recorded for epic children that the drain merges, and that recording
is a race unrelated to the prompt. The treatment wording becomes the only wording.

## Data

Snapshot taken 2026-12-19 from the live DB (read-only), joined with GitHub. The 665 sessions were
enrolled from 2026-12-10 to 2026-12-19 (352 control, 313 treatment). 525 of them have a PR (278
control, 247 treatment).

- **Report-counted merged** is what `experiment-report` counts: `delivery_facts.mergedAt IS NOT NULL`.
- **GitHub merged** is the PR's real `state` from the GitHub GraphQL API.
- **Merge path** classification:
  - `merged-epic-child`: merged into an `epic/*` integration branch (by the drain, `retireEpicChild`).
  - `merged-train`: merged into the default branch in a repo or session with auto-merge on
    (`AutoMergeService`).
  - `merged-operator`: merged into the default branch otherwise, i.e. a merge the operator started.
  - `closed-unmerged` / `closed-superseded`: closed without a merge, `superseded` when another PR
    for the same issue merged. **Neither occurred.**
  - `open`: still open.

### Ground truth

|                                         | control         | treatment       | Δ (95% CI)           |
| --------------------------------------- | --------------- | --------------- | -------------------- |
| report-counted merged                   | 212/278 (76.3%) | 174/247 (70.4%) | −5.8pp               |
| GitHub merged                           | 277/278 (99.6%) | 247/247 (100%)  | +0.4pp [−0.3, +1.1]  |
| report-counted, excluding epic children | 120/122 (98.4%) | 97/98 (99.0%)   | +0.6pp [−2.4, +3.6]  |
| report-counted, epic children only      | 92/156 (59.0%)  | 77/149 (51.7%)  | −7.3pp [−18.4, +3.8] |

### By merge path

| path              | control: report-counted merged | treatment: report-counted merged | Δ pp | control: GitHub merged | treatment: GitHub merged |
| ----------------- | ------------------------------ | -------------------------------- | ---- | ---------------------- | ------------------------ |
| merged-epic-child | 92/156 (59.0%)                 | 77/149 (51.7%)                   | -7.3 | 156/156 (100.0%)       | 149/149 (100.0%)         |
| merged-operator   | 82/83 (98.8%)                  | 63/64 (98.4%)                    | -0.4 | 83/83 (100.0%)         | 64/64 (100.0%)           |
| merged-train      | 38/38 (100.0%)                 | 34/34 (100.0%)                   | 0.0  | 38/38 (100.0%)         | 34/34 (100.0%)           |
| open              | 0/1 (0.0%)                     | –                                | –    | 0/1 (0.0%)             | –                        |

### By repo

| repo                | auto-merge | control: report-counted merged | treatment: report-counted merged | Δ pp  | control: GitHub merged | treatment: GitHub merged |
| ------------------- | ---------- | ------------------------------ | -------------------------------- | ----- | ---------------------- | ------------------------ |
| aetherial           | on         | 34/38 (89.5%)                  | 27/30 (90.0%)                    | 0.5   | 38/38 (100.0%)         | 30/30 (100.0%)           |
| awareness           | off        | 26/36 (72.2%)                  | 15/26 (57.7%)                    | -14.5 | 36/36 (100.0%)         | 26/26 (100.0%)           |
| calendar            | off        | 12/15 (80.0%)                  | 5/7 (71.4%)                      | -8.6  | 15/15 (100.0%)         | 7/7 (100.0%)             |
| cve-monitor         | off        | 70/102 (68.6%)                 | 68/103 (66.0%)                   | -2.6  | 102/102 (100.0%)       | 103/103 (100.0%)         |
| flowagent           | off        | 4/5 (80.0%)                    | 2/3 (66.7%)                      | -13.3 | 5/5 (100.0%)           | 3/3 (100.0%)             |
| kapito              | off        | 2/2 (100.0%)                   | 1/1 (100.0%)                     | 0.0   | 2/2 (100.0%)           | 1/1 (100.0%)             |
| karisto             | off        | 4/4 (100.0%)                   | 3/3 (100.0%)                     | 0.0   | 4/4 (100.0%)           | 3/3 (100.0%)             |
| konkordo            | off        | 7/7 (100.0%)                   | 2/2 (100.0%)                     | 0.0   | 7/7 (100.0%)           | 2/2 (100.0%)             |
| kronisto            | off        | 1/1 (100.0%)                   | –                                | –     | 1/1 (100.0%)           | –                        |
| msp-mcp             | off        | 4/4 (100.0%)                   | 6/6 (100.0%)                     | 0.0   | 4/4 (100.0%)           | 6/6 (100.0%)             |
| pulse               | off        | 2/2 (100.0%)                   | –                                | –     | 2/2 (100.0%)           | –                        |
| relay               | on         | 9/10 (90.0%)                   | 8/10 (80.0%)                     | -10.0 | 10/10 (100.0%)         | 10/10 (100.0%)           |
| rosenpark-datalayer | off        | 15/23 (65.2%)                  | 11/19 (57.9%)                    | -7.3  | 23/23 (100.0%)         | 19/19 (100.0%)           |
| second-brain-mcp    | on         | 9/13 (69.2%)                   | 11/18 (61.1%)                    | -8.1  | 13/13 (100.0%)         | 18/18 (100.0%)           |
| shepherd            | off        | 9/10 (90.0%)                   | 12/14 (85.7%)                    | -4.3  | 9/10 (90.0%)           | 14/14 (100.0%)           |
| summerween          | off        | 2/2 (100.0%)                   | –                                | –     | 2/2 (100.0%)           | –                        |
| topmedia-portal     | off        | 1/1 (100.0%)                   | 1/1 (100.0%)                     | 0.0   | 1/1 (100.0%)           | 1/1 (100.0%)             |
| uptime-kuma         | off        | 1/3 (33.3%)                    | 2/4 (50.0%)                      | 16.7  | 3/3 (100.0%)           | 4/4 (100.0%)             |

### By auto-merge

| auto-merge | control: report-counted merged | treatment: report-counted merged | Δ pp | control: GitHub merged | treatment: GitHub merged |
| ---------- | ------------------------------ | -------------------------------- | ---- | ---------------------- | ------------------------ |
| off        | 160/217 (73.7%)                | 128/189 (67.7%)                  | -6.0 | 216/217 (99.5%)        | 189/189 (100.0%)         |
| on         | 52/61 (85.2%)                  | 46/58 (79.3%)                    | -5.9 | 61/61 (100.0%)         | 58/58 (100.0%)           |

### By enrollment day

| day        | control: report-counted merged | treatment: report-counted merged | Δ pp  | control: GitHub merged | treatment: GitHub merged |
| ---------- | ------------------------------ | -------------------------------- | ----- | ---------------------- | ------------------------ |
| 2026-12-10 | 12/16 (75.0%)                  | 11/18 (61.1%)                    | -13.9 | 16/16 (100.0%)         | 18/18 (100.0%)           |
| 2026-12-11 | 18/20 (90.0%)                  | 14/16 (87.5%)                    | -2.5  | 20/20 (100.0%)         | 16/16 (100.0%)           |
| 2026-12-12 | 4/5 (80.0%)                    | 5/5 (100.0%)                     | 20.0  | 5/5 (100.0%)           | 5/5 (100.0%)             |
| 2026-12-13 | 10/13 (76.9%)                  | 10/13 (76.9%)                    | 0.0   | 13/13 (100.0%)         | 13/13 (100.0%)           |
| 2026-12-14 | 18/22 (81.8%)                  | 16/20 (80.0%)                    | -1.8  | 22/22 (100.0%)         | 20/20 (100.0%)           |
| 2026-12-15 | 19/36 (52.8%)                  | 11/32 (34.4%)                    | -18.4 | 36/36 (100.0%)         | 32/32 (100.0%)           |
| 2026-12-16 | 40/53 (75.5%)                  | 40/51 (78.4%)                    | 3.0   | 53/53 (100.0%)         | 51/51 (100.0%)           |
| 2026-12-17 | 31/34 (91.2%)                  | 22/31 (71.0%)                    | -20.2 | 34/34 (100.0%)         | 31/31 (100.0%)           |
| 2026-12-18 | 26/32 (81.3%)                  | 20/25 (80.0%)                    | -1.2  | 32/32 (100.0%)         | 25/25 (100.0%)           |
| 2026-12-19 | 34/47 (72.3%)                  | 25/36 (69.4%)                    | -2.9  | 46/47 (97.9%)          | 36/36 (100.0%)           |

### Epic-child share by day

| day        | control epic share | treatment epic share |
| ---------- | ------------------ | -------------------- |
| 2026-12-10 | 6/16 (37.5%)       | 7/18 (38.9%)         |
| 2026-12-11 | 5/20 (25.0%)       | 4/16 (25.0%)         |
| 2026-12-12 | 3/5 (60.0%)        | 2/5 (40.0%)          |
| 2026-12-13 | 8/13 (61.5%)       | 8/13 (61.5%)         |
| 2026-12-14 | 8/22 (36.4%)       | 8/20 (40.0%)         |
| 2026-12-15 | 23/36 (63.9%)      | 25/32 (78.1%)        |
| 2026-12-16 | 33/53 (62.3%)      | 32/51 (62.7%)        |
| 2026-12-17 | 15/34 (44.1%)      | 21/31 (67.7%)        |
| 2026-12-18 | 24/32 (75.0%)      | 13/25 (52.0%)        |
| 2026-12-19 | 31/47 (66.0%)      | 29/36 (80.6%)        |

## Why epic children go uncounted

`delivery_facts.mergedAt` has two write sites (`src/delivery.ts`):

1. `SessionStore.archive(id, "merged")` stamps it. That covers the merge train and every session
   reaped as merged.
2. `DeliveryFactsService.onGit` stamps it when the PR poller _observes_ `state: "merged"`.

The drain's epic-child retire (`src/drain.ts`, `retireEpicChild`) squash-merges the child PR into
the epic branch and archives the session with reason `"drain"`. That reason does not stamp
`mergedAt`. So the fact is written only if the poller observes the merged PR before the session is
torn down, which is a timing race between the drain tick and the poller. That is why 41% to 48% of
real epic-child merges are missing from the report, in both arms.

The arms differ only in how many epic children they happen to contain. The two days with the
biggest dips are 2026-12-15 (−18.4pp) and 2026-12-17 (−20.2pp). On both, treatment had a much higher
epic-child share (78% vs 64%, 68% vs 44%). On 2026-12-18 the shares flip (52% vs 75%) and so does
the gap. Repos and auto-merge on/off show the same pattern: the gap tracks the epic-child mix, never
a merge path a prompt could plausibly change (operator merges and merge-train merges are about 100%
in both arms).

## Decision

Noise. `boosters` is removed from `PROMPT_EXPERIMENTS` and the treatment wording is baked into the
source prompts. A golden test (`test/prompt-golden.test.ts`) was captured from the treatment path
before the removal. Stored `prompt_experiment_arms` rows for `boosters` stay in the DB. The
`self-review` experiment is unaffected.

Follow-up: drain-archived epic children never get `mergedAt`. That also undercounts the delivery
metrics, which read `listMergedDeliveryFacts`. Tracked separately.

## Method (reproducible)

```sql
-- live DB, read-only
SELECT a.sessionId, a.arm, a.path, a.enrolledAt, df.repoPath, df.prNumber, df.mergedAt,
       df.issueNumber, s.archiveReason, s.autoMergeEnabled
FROM prompt_experiment_arms a
LEFT JOIN delivery_facts df ON df.sessionId = a.sessionId
LEFT JOIN sessions s ON s.id = a.sessionId
WHERE a.experiment = 'boosters';
```

For each `(repo, prNumber)`, fetch `state mergedAt baseRefName mergedBy{login}` with
`gh api graphql` (batched `pullRequest(number:)` aliases per repo). Auto-merge repos come from
`repo_config.autoMergeEnabled` (aetherial, relay, second-brain-mcp among the enrolled repos), and a
surviving session's own `autoMergeEnabled` overrides it. All merges were made by the operator's
GitHub login, plus one by a bot, so `mergedBy` does not tell the paths apart. Base branch and
auto-merge config do.
