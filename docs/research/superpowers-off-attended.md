# Research: the `superpowers-off-attended` experiment

The `superpowers-off-attended` prompt experiment (#4445) tested whether attended Claude sessions do
better or worse without the superpowers plugin. Treatment sessions started with every
`superpowers@*` plugin switched off in the spawn overlay: no SessionStart "you must invoke a skill"
prompt and none of the plugin's skills. The agent got no notice of this. The baseline measurement is
in [`attended-plugin-context-2026-12-09.md`](attended-plugin-context-2026-12-09.md).

**Verdict: no detectable benefit from the plugin, and sessions are probably about 10% cheaper without
it. Superpowers is now off by default in attended Claude sessions, with a setting to turn it back on.**

## Data

`bun run experiment-report superpowers-off-attended --md` against the live DB on 2026-12-30. Sessions
were enrolled from 2026-12-10, 50/50 by session id. The target was about 400 sessions per arm.

| metric                                             | control         | treatment        | Δ (95% CI)               |
| -------------------------------------------------- | --------------- | ---------------- | ------------------------ |
| sessions enrolled                                  | 439             | 385              |                          |
| sessions with a PR                                 | 279             | 246              | +0.3pp [-6.2, 6.9]       |
| task cost-units, geomean (n 428/367)               | 2.99            | 2.70             | ×0.90 [0.79, 1.02]       |
| task cost-units, mean / median                     | 4.63 / 3.04     | 4.12 / 2.75      |                          |
| exec-phase cost-units, geomean (n 265/221)         | 2.33            | 2.14             | ×0.92 [0.76, 1.10]       |
| reviewer tokens per session (critic + plan review) | 1304501         | 1317916          | +13414 [-320271, 347100] |
| critic runs ending in error                        | 0.6% (3/474)    | 0.9% (4/443)     | +0.3pp [-0.9, 1.4]       |
| plan-review runs ending in error                   | 0.3% (1/331)    | 0.0% (0/272)     | -0.3pp [-0.9, 0.3]       |
| critic rounds per PR                               | 1.80            | 1.90             | +0.10 [-0.21, 0.41]      |
| first critic verdict = changes                     | 26.2% (73/279)  | 30.0% (72/240)   | +3.8pp [-3.9, 11.6]      |
| critic runs requesting changes                     | 25.5% (128/502) | 25.6% (120/468)  | +0.1pp [-5.4, 5.6]       |
| first CI red                                       | 23.0% (64/278)  | 19.0% (45/237)   | -4.0pp [-11.1, 3.0]      |
| plan-gate rounds (plan-gated PRs)                  | 1.22            | 1.18             | -0.04 [-0.13, 0.05]      |
| minutes to PR, median                              | 22              | 18               |                          |
| PRs merged                                         | 99.6% (278/279) | 100.0% (246/246) | +0.4pp [-0.3, 1.1]       |

### By enrollment path

| path      | arm       | sessions | PRs | cost geomean | 1st verdict changes | CI red         |
| --------- | --------- | -------- | --- | ------------ | ------------------- | -------------- |
| attended  | control   | 84       | 23  | 2.27         | 47.8% (11/23)       | 17.4% (4/23)   |
| attended  | treatment | 79       | 22  | 2.16         | 31.3% (5/16)        | 11.8% (2/17)   |
| autopilot | control   | 52       | 0   | 1.28         | –                   | –              |
| autopilot | treatment | 46       | 0   | 1.09         | –                   | –              |
| plan-gate | control   | 303      | 256 | 3.75         | 24.2% (62/256)      | 23.5% (60/255) |
| plan-gate | treatment | 260      | 224 | 3.41         | 29.9% (67/224)      | 19.5% (43/220) |

Δ is treatment − control with a 95% interval (normal approximation). An interval that spans 0 (or
×1.00) means no detectable difference at this sample size, not that the arms are equal. Cost-units are
the relative per-Mtok proxy from `src/pricing.ts`, not dollars, and cover archived sessions only.
Exec-phase cost covers plan-gated sessions whose transcript was still on disk. The critic, CI,
plan-gate, merge and time-to-PR rows cover sessions that opened a PR.

## Reading

- **Cost:** the best estimate is 10% cheaper without the plugin. The interval just includes no saving.
- **Quality:** no metric moved detectably. First-round change requests rose and first CI failures
  fell, both within noise.

## Limits

- The result was read after 3 weeks instead of the planned 4. The session target was about met.
- Up to about 12pp more first-round change requests is still compatible with the data.
- The numbers don't show whether people miss the skills when they work in a session themselves. The
  sessions without plan gate or autopilot are few (84 / 79) and rarely open a PR.
- Drain-trimmed and Codex sessions were never enrolled.

## Decision

Operator decision, 2026-12-30: take the treatment. New and resumed Claude sessions that drain did not
start run without superpowers unless **Settings → Session → Superpowers in attended sessions** is on
or the repo's plugin allowlist contains the plugin.

This was the last registered prompt experiment, so the experiment code went with it: the registry,
the Settings block, the `promptExperiments` API field and the `experiment-report` script. The tables
above are the final record. Existing `prompt_experiment_arms` rows stay in the DB.
