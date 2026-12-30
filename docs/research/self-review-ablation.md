# Research: the `self-review` experiment

The `self-review` prompt experiment (#4442, `src/prompt-experiments.ts`) tested whether telling an
agent to review its own diff before opening the PR earns its cost. Treatment sessions lost three
clauses: the "Then self-review the diff you produced…" sentence in the autopilot directive, the same
sentence in the plan's Go message, and the engineering posture's "never declare work done before
verifying against them". The lint/check/test instruction stayed in both arms.

**Verdict: no measurable benefit. The clauses are dropped for Claude and kept for Codex**, which was
never enrolled.

## Data

`bun run experiment-report self-review --md` against the live DB on 2026-12-30. Sessions were
enrolled from 2026-12-10, 50/50 by session id. The target was 120 PR sessions per arm.

| metric                                             | control          | treatment       | Δ (95% CI)               |
| -------------------------------------------------- | ---------------- | --------------- | ------------------------ |
| sessions enrolled                                  | 785              | 740             |                          |
| sessions with a PR                                 | 613              | 573             | -0.7pp [-4.8, 3.5]       |
| task cost-units, geomean (n 772/724)               | 3.53             | 3.28            | ×0.93 [0.85, 1.01]       |
| task cost-units, mean / median                     | 4.88 / 3.76      | 4.66 / 3.42     |                          |
| exec-phase cost-units, geomean (n 597/547)         | 2.62             | 2.44            | ×0.93 [0.84, 1.03]       |
| reviewer tokens per session (critic + plan review) | 1745044          | 1663874         | -81170 [-307618, 145278] |
| critic runs ending in error                        | 0.9% (9/1028)    | 0.9% (8/937)    | -0.0pp [-0.8, 0.8]       |
| plan-review runs ending in error                   | 0.4% (3/711)     | 0.0% (0/637)    | -0.4pp [-0.9, 0.1]       |
| critic rounds per PR                               | 1.75             | 1.69            | -0.06 [-0.22, 0.10]      |
| first critic verdict = changes                     | 30.2% (184/609)  | 33.6% (190/566) | +3.4pp [-2.0, 8.7]       |
| critic runs requesting changes                     | 25.2% (270/1073) | 27.0% (262/970) | +1.8pp [-2.0, 5.7]       |
| first CI red                                       | 20.8% (126/605)  | 17.8% (101/566) | -3.0pp [-7.5, 1.5]       |
| plan-gate rounds (plan-gated PRs)                  | 1.18             | 1.14            | -0.04 [-0.08, 0.01]      |
| minutes to PR, median                              | 20               | 19              |                          |
| PRs merged                                         | 99.5% (610/613)  | 99.7% (571/573) | +0.1pp [-0.6, 0.9]       |

Cost-units are the relative per-Mtok proxy from `src/pricing.ts`, not dollars.

### Splits

Taken minutes after the report, from archived sessions (model) and all enrolled sessions (week).

| split                 | cost geomean, control | cost geomean, treatment | first verdict = changes, control | treatment |
| --------------------- | --------------------- | ----------------------- | -------------------------------- | --------- |
| Opus 5.5              | 3.62                  | 3.44                    | 119/452                          | 128/418   |
| Opus 5.6              | 3.30                  | 2.90                    | 63/153                           | 59/141    |
| week 49 (from Dec 10) | 3.25                  | 2.89                    | 14/51                            | 10/50     |
| week 50               | 3.74                  | 3.67                    | 76/278                           | 90/279    |
| week 51               | 3.50                  | 3.17                    | 60/189                           | 54/159    |
| week 52 (to Dec 30)   | 3.16                  | 2.73                    | 34/91                            | 36/78     |

## Reading

- **Cost:** the 23% saving that motivated the test is ruled out. The best estimate is 7%, and the
  interval just includes no saving. The direction is the same for both models and in every week.
- **Quality:** no metric moved detectably. The test was sized to catch a regression of 10pp or more in
  the first critic verdict, and that is ruled out. A rise of up to about 9pp is not.

## Limits

- Nearly every PR here had a critic verdict. The result says little about repos without a critic.
- The three clauses were dropped together, so their effects cannot be told apart.
- Codex sessions were never enrolled.

## Decision

Operator decision, 2026-12-30: drop the clauses for Claude, keep the Codex prompts as they are, and
remove `self-review` from `PROMPT_EXPERIMENTS`. Stored `prompt_experiment_arms` rows stay in the DB.
`experiment-report` no longer accepts the retired id, so the table above is the final record.
