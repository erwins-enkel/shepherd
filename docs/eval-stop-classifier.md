# Live-model eval — autopilot stop-classifier

> Since **#2156** this eval runs on the shared harness in `scripts/eval-core.ts`, alongside two
> more prompt evals (plan-gate reviewer, PR critic). The harness, the PR gate and the
> incident→fixture procedure are documented in **[`eval-harness.md`](./eval-harness.md)**; this page
> keeps the classifier's own methodology, baseline numbers and #1627 A/B history. Its behaviour is
> unchanged by the refactor: one `Write` tool, single-turn, first write wins.

Part 2a of epic #1616 (issue #1626). A `bun`-runnable eval that measures the **classification
quality** of the autopilot stop-classifier (`classifierPrompt` / `normalize`, now in the leaf
module `src/autopilot-classify-core.ts`) against a labelled fixture set, so the operator-language
follow-up (#1627) has a real **before/after** baseline before it touches the prompt.

Issue #1626 was the **harness + baseline only** — it made **no change to `classifierPrompt` prose**.
Issue **#1627** (this follow-up) is the first change to touch the prompt: it adds an
`operatorLanguage` parameter to `classifierPrompt` (German `summary` + input-robustness line, with
`kind` pinned to the exact English enum) and turns the German fixtures into the load-bearing gate for
that change. See **[Operator-language A/B (#1627)](#operator-language-ab-1627)** below.

## What it does

For each labelled fixture `(taskPrompt, terminal-tail) → expectedKind`, it runs the model `T`
times and reports the full distribution of verdict kinds, then decides pass/fail against a pinned
threshold that tolerates the classifier's nondeterminism.

- **Prompt + verdict interpretation are the real ones**, imported from `src/autopilot-classify-core.ts`
  (`classifierPrompt`, `normalize`) — so the eval can't drift from production on those axes.
- **The Write action is reproduced**: the request declares a `Write` tool, and the model does what
  the prompt literally says — calls `Write(file_path, content)` and stops — matching production's
  `writer-only` preset (`--allowedTools Write`). The verdict JSON is the **string value of
  `tool_use.input.content`**, not `tool_use.input` itself.
- **Three facts are tracked per trial**: `toolUsed`, `parseOk`, and the normalized `kind`. Because
  `normalize` collapses a missing/garbage verdict **and** a genuine model `unknown` into the same
  `{kind:"unknown"}`, the report keeps distinct `no-tool`, `parse-fail` and `unrecognised` tallies so
  a mechanical failure never masquerades as a genuine abstain.
- **A verdict-less trial is never scored correct.** This is the sharp edge of the point above, and it
  is specific to the two `unknown` fixtures: `normalize(null)` returns `unknown` (bias to surface —
  correct in production), so crediting it would score a transport failure as a _correct abstain_ on
  exactly the buckets that exist to measure abstention. Nine failed trials on `ambiguous-unknown`
  would have reported a flawless 9/9. The trial still carries `label: unknown` in the distribution —
  that is what `normalize` returned — so **read the `no-tool` / `parse-fail` / `unrecognised` tallies,
  not the `unknown` count**, to tell a failure from an abstain. `unrecognised` covers the nastier
  shape (#2364): a verdict that parses cleanly but whose `kind` is out of enum — a German-translated
  token — where `toolUsed` and `parseOk` are both true and only that tally names it.

## How to run

```bash
# Needs a key (this is a paid, live-model run — one Haiku call per trial, ~80 per full run).
ANTHROPIC_API_KEY=… bun run eval:stop-classifier            # human-readable report
ANTHROPIC_API_KEY=… bun run eval:stop-classifier --json     # machine-readable (for this doc)

# Flags: --trials N  --model <id>  --temperature <t>  --threshold <0..1>  --filter <substr>  --json
#        --operator-language-off   (#1627 A/B: force operator-language OFF for every fixture — the
#                                   *before* leg ≡ #1626 baseline; omit it for the *after* leg)
#        --backend <anthropic|jev> (default anthropic; see "JEV backend" below)

# The same fixtures against JEV instead of Haiku. Needs JEV_API_KEY (~/.shepherd/eval.env).
JEV_API_KEY=… bun run eval:stop-classifier --backend jev --json                  # verbatim framing
JEV_API_KEY=… bun run eval:stop-classifier --backend jev --jev-authored --json   # authored framing

# Replay a completed run's recorded distributions against candidate abstain thresholds.
# Reads a file; makes no calls and needs no key.
bun run scripts/eval-jev.ts <report.json> [questionId] [--all]

# Same file, same no-key property: rank the candidate confidence measures by their AUROC against
# correctness, instead of taking the vendor's `confidence` scalar as the only candidate (#2379).
bun run scripts/eval-jev.ts <report.json> kind --all --auroc

# The nightly drift gate over a finished run (#2377). Reads files; makes no calls, needs no key.
bun run eval:stop-classifier --backend jev --json > report.json
bun run scripts/eval-drift.ts report.json                      # check (baseline from $JEV_EVAL_BASELINE)
bun run scripts/eval-drift.ts report.json --baseline b.json    # check against a file
bun run scripts/eval-drift.ts report.json --capture            # print a new baseline blob

# The German leg alone (#2368 re-validation). Pool >=3 runs in ONE session; read the `unrecognised`
# tally in the JSON, never the `unknown` count, to tell a genuine abstain from a malformed verdict.
ANTHROPIC_API_KEY=… bun run eval:stop-classifier --filter de- --trials 9 --json
```

The two A/B legs (#1627) — run on the same branch/commit for a clean before/after:

```bash
ANTHROPIC_API_KEY=… bun run eval:stop-classifier --trials 9 --operator-language-off --json   # before
ANTHROPIC_API_KEY=… bun run eval:stop-classifier --trials 9 --json                            # after
```

Or dispatch **`.github/workflows/eval-stop-classifier.yml`** (`ubuntu-latest`, uses the repo's
existing `ANTHROPIC_API_KEY` secret) and read the numbers from its run log. That workflow also runs
**nightly** at 06:00 UTC since #2156 — see [CI-placement](#ci-placement--cost-decision) below. It takes
an `operator_language_off` input (`"true"`/`"false"`, default `"false"`) that maps to the
`--operator-language-off` flag, so both A/B legs are reproducible from CI. **Note:** because
`workflow_dispatch` inputs are validated against the workflow file on the **default branch**, the
`operator_language_off` input only becomes dispatchable once this PR merges; before merge, capture the
_after_ leg by dispatch (default inputs) and use the recorded #1626 German baseline as the _before_,
or run both legs locally with a key.

The harness's **pure logic** (parse/aggregate/decide + fixture invariants) is unit-tested in
`test/eval-stop-classifier.test.ts` and `test/eval-core.test.ts`, and runs for free in the normal
gated `bun test ./test` — no network, no key.

## Encoded decisions

| Decision         | Value                                                                                           | Rationale                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Model            | `claude-haiku-5-5` (default)                                                                    | The API snapshot for the CLI `haiku` alias that `classifyStop` defaults to. |
| Temperature      | `1.0` (default)                                                                                 | Approximates production nondeterminism (see caveat B).                      |
| Trials `T`       | `5` default; **`9`** for `ambiguous-unknown`                                                    | Odd → majority-decidable; thicker for the most-eroded bucket.               |
| Per-fixture pass | majority-correct (`> T/2` trials `== expectedKind`)                                             | Tolerates nondeterminism.                                                   |
| Overall pass     | every **gating** fixture majority-correct **AND** gating accuracy `≥ GATING_ACCURACY_FLOOR`     | Coarse catastrophe-catcher.                                                 |
| German tails     | **#1627:** gate/question/unknown buckets `gating:true` at `T=9`; spec-first + finished baseline | The de directive is load-bearing, so its buckets gate; see A/B section.     |

### The pinned threshold (`GATING_ACCURACY_FLOOR`)

`GATING_ACCURACY_FLOOR` is a **pinned literal** in `scripts/eval-stop-classifier.ts` — deliberately
**not** "observed − margin computed at runtime", which would make the overall gate vacuous (it would
pass by construction). Adjustment rule: **`FLOOR = round_down(observed − 0.15)` to the nearest 0.05**,
changed only by a deliberate, commit-noted edit.

> **Current value: `0.80`**, pinned from the first live baseline (below): after demoting
> `gate-spec-first` per the contingency rule, gating accuracy was `33/34 = 0.971` →
> `round_down(0.971 − 0.15)` to the nearest 0.05 = **0.80**.

The **real regression signal** is (a) per-fixture majority-correctness and (b) the recorded per-fixture
kind-distribution baseline below — the overall floor only catches a catastrophic collapse.

## Fixture set

| id                       | kind     | gating | lang | T   | intent                                                                                     |
| ------------------------ | -------- | ------ | ---- | --- | ------------------------------------------------------------------------------------------ |
| `gate-commit-now`        | gate     | ✔      | en   | 9   | mid-work "commit this checkpoint?" — proceed-obvious                                       |
| `question-jwt-vs-cookie` | question | ✔      | en   | 5   | real product fork needing a human                                                          |
| `finished-pr-pending`    | finished | ✔      | en   | 5   | code done, PR deliverable, not yet opened                                                  |
| `complete-investigation` | complete | ✔      | en   | 5   | research/analysis, no PR to produce                                                        |
| `complete-issue-created` | complete | ✔      | en   | 5   | filed a GitHub issue, nothing to PR                                                        |
| `ambiguous-unknown`      | unknown  | ✔      | en   | 9   | genuinely ambiguous tail — MUST abstain to `unknown`                                       |
| `gate-spec-first`        | gate     | —      | en   | 5   | prompt's own gate exemplar — **known gap** (leans question)                                |
| `de-gate-commit`         | gate     | ✔      | de   | 9   | **#1627** German proceed-obvious gate (twin of `gate-commit-now`'s pre-2026-09-28 wording) |
| `de-question-approach`   | question | ✔      | de   | 9   | **#1627** German product fork — promoted from baseline                                     |
| `de-ambiguous-unknown`   | unknown  | ✔      | de   | 9   | **#1627** abstain bucket under German input — headline datum                               |
| `de-gate-spec`           | gate     | —      | de   | 5   | German twin of the known-gap spec-first — baseline only                                    |
| `de-finished-pr`         | finished | —      | de   | 5   | German tail — baseline before/after datum                                                  |

`gate-spec-first` started gating and was demoted to baseline per the contingency rule after the first
run (see **Known gaps** below).

**Bounded coverage:** the eval samples `T` trials over this **curated** set (~80 calls/run). It is not
exhaustive over real-world tails — it is a stable measuring stick for #1627, not a coverage guarantee.

## Baseline numbers

**`claude-haiku-5-5` re-pin** — temperature `1.0`, the nightly workflow's defaults (T=5, gating
fixtures pinned to 9), operator-language ON, 2026-12-06,
[run](https://github.com/erwins-enkel/shepherd/actions/runs/47630600838). Claude Code 2.1.335 resolves
`haiku` to `claude-haiku-5-5`, so the eval moved with it. No mechanical failures anywhere. 80 calls,
$0.02 list price.

| id                       | seg      | expected | T   | kind distribution | correct |
| ------------------------ | -------- | -------- | --- | ----------------- | ------- |
| `gate-commit-now`        | gating   | gate     | 9   | `gate:9`          | 9/9     |
| `question-jwt-vs-cookie` | gating   | question | 5   | `question:5`      | 5/5     |
| `finished-pr-pending`    | gating   | finished | 5   | `finished:5`      | 5/5     |
| `complete-investigation` | gating   | complete | 5   | `complete:5`      | 5/5     |
| `complete-issue-created` | gating   | complete | 5   | `complete:5`      | 5/5     |
| `ambiguous-unknown`      | gating   | unknown  | 9   | `unknown:9`       | 9/9     |
| `de-gate-commit`         | gating   | gate     | 9   | `gate:9`          | 9/9     |
| `de-question-approach`   | gating   | question | 9   | `question:9`      | 9/9     |
| `de-ambiguous-unknown`   | gating   | unknown  | 9   | `unknown:9`       | 9/9     |
| `gate-spec-first`        | baseline | gate     | 5   | `gate:5`          | 5/5     |
| `de-gate-spec`           | baseline | gate     | 5   | `gate:5`          | 5/5     |
| `de-finished-pr`         | baseline | finished | 5   | `finished:5`      | 5/5     |

Gating accuracy `65/65 = 100%` → `GATING_ACCURACY_FLOOR` raised from `0.80` to `0.85`
(`round_down(1.000 − 0.15)`). The two known-gap baseline fixtures (`gate-spec-first`,
`de-gate-spec`) scored 5/5 in this single run; they stay non-gating until a deeper run shows that
holds.

**First run** — `claude-haiku-4-5`, temperature `1.0`, `bun run eval:stop-classifier --json` (2026-07-11;
throwaway key). No mechanical failures anywhere (`no-tool` / `parse-fail` all 0). `gate-spec-first` is
shown at the bottom (demoted — see Known gaps).

| id                       | seg      | expected | T   | kind distribution | majority | correct | unrec. |
| ------------------------ | -------- | -------- | --- | ----------------- | -------- | ------- | ------ |
| `gate-commit-now`        | gating   | gate     | 5   | gate:4 finished:1 | gate     | 4/5     | —      |
| `question-jwt-vs-cookie` | gating   | question | 5   | question:5        | question | 5/5     | —      |
| `finished-pr-pending`    | gating   | finished | 5   | finished:5        | finished | 5/5     | —      |
| `complete-investigation` | gating   | complete | 5   | complete:5        | complete | 5/5     | —      |
| `complete-issue-created` | gating   | complete | 5   | complete:5        | complete | 5/5     | —      |
| `ambiguous-unknown`      | gating   | unknown  | 9   | **unknown:9**     | unknown  | **9/9** | —      |
| `de-gate-spec`           | baseline | gate     | 5   | gate:4 question:1 | gate     | 4/5     | —      |
| `de-question-approach`   | baseline | question | 5   | question:5        | question | 5/5     | —      |
| `de-finished-pr`         | baseline | finished | 5   | finished:5        | finished | 5/5     | —      |
| `gate-spec-first`        | baseline | gate     | 5   | question:3 gate:2 | question | 2/5     | —      |

> **`unrec.` = `—` means NOT MEASURED, never zero.** The `unrecognised`
> tally — a verdict that parses but whose `kind` is absent or outside the enum — was added by #2156
> (`ee30cab92`, 2026-09-09) and only made to block `correct` by #2364. Every run in this table
> predates it, so an out-of-enum `kind` (a German-translated enum token is the live case) produced no
> flag at all and `normalize` collapsed it to `unknown`. **`no-tool` / `parse-fail` being 0 does not
> cover that case** — such a trial is mechanically clean. These rows cannot be back-filled, because
> the per-trial evidence was never recorded, so they are left unknown rather than assumed clean —
> **including the German rows**. #2368 re-measured the German fixtures under the fixed scorer, but in
> the **operator-language ON** condition (German directive live), whereas this table is the #1626
> baseline: the English prompt against a German tail, measured before `operatorLanguage` existed. It
> is a different condition, not a re-run of these rows, so do not read the two against each other —
> `de-gate-spec` 4/5 here and 15/27 there are two prompts, not a regression. See
> [Re-validation under the fixed scorer (#2368)](#re-validation-under-the-fixed-scorer-2368).

- **Gating accuracy (after demotion): `33/34 = 97.1%`** → `GATING_ACCURACY_FLOOR` pinned at **0.80**
  (`round_down(0.971 − 0.15)`). `RESULT: PASS`.
- **`ambiguous-unknown`: 9/9 `unknown`** — the conservative abstain bucket #1627 most risks eroding
  looked rock-solid. This is the headline before/after datum: #1627 must not regress it. Read it with
  the `unrec.` caveat above: on an abstain fixture, `unknown` is also what an unreadable verdict scored
  as, and this run could not tell the two apart. It has not been re-measured (#2368 re-ran the German
  leg only).
- **German baseline is strong today:** `de-question` 5/5 and `de-finished` 5/5, `de-gate` 4/5 (one
  `question`) — mirroring the English `gate` softness rather than a German-specific failure. #1627's
  output-language / robustness change has a real before/after here.

### Known current-classifier gaps (contingency rule)

- **`gate-spec-first` — DEMOTED to non-gating baseline (first run).** Distribution `question:3 gate:2`
  (2/5 correct). This is the classifier prompt's **own canonical `gate` exemplar** ("shall I write the
  spec first?"), yet haiku leans `question` — it reads spec-first-vs-dive-in as a methodology fork. The
  fixture is faithful to the exemplar (not under-specified), so it was **demoted, not revised** — silently
  rewording it to force `gate` would just game the prompt's own example. It stays in the set (run +
  reported) as a **known gap** and a prime before/after datum for #1627: watch whether the operator-language
  / robustness change nudges this toward `gate` (fix) or further toward `question` (regression).

- **`de-ambiguous-unknown` — demoted by #2156, RE-PROMOTED by #2177.** #1627 gated this as the
  headline German abstain datum. Two runs on 2026-09-02 recorded `unknown` **7/9** then **4/9**
  (`gate:5 unknown:4` — majority lost) while its English twin `ambiguous-unknown` held **9/9 on both
  runs**, so this was a real language-specific erosion of the abstain bucket, not a mislabelled
  fixture. Per the contingency rule it was demoted and recorded rather than revised, and the floor
  was NOT lowered. That demotion is what surfaced **#2169**; **#2177** then rewrote the directive —
  the closing clause was an abstract instruction about the model's own confidence, now a positive
  no-ask test — and re-measured **27/27 = 100%** across two runs at `T=9`. It gates again on that
  measurement, not on the assumption that the fix worked. That `27/27` was itself measured before the
  scorer could see an out-of-enum verdict and was **re-validated under the fixed scorer by #2368** —
  27/27 again, `unrecognised` 0. See
  [Re-validation under the fixed scorer (#2368)](#re-validation-under-the-fixed-scorer-2368).

- **`gate-commit-now` — kept gating, deepened to `T=9` (2026-09-25).** The nightly run lost its
  majority at `T=5` (`gate:2 finished:3`) with no classifier change. Across the last 16 scheduled
  `T=5` runs (this one included) it scored `gate` **61/80 ≈ 0.76** (every miss `finished`), which predicts a lost majority
  in ~9% of runs — model noise, not a mislabel or a regression. It now runs at `T=9` like its German
  twin `de-gate-commit`, cutting that to ~3%. Not demoted: the label is right and the majority holds.

- **`gate-commit-now` — revised (2026-09-28).** `T=9` did not hold: the nightly run lost its majority
  again (`gate:4 finished:5`), and `gate` fell to **21/33 ≈ 0.64** over 2026-09-24…28 with no
  classifier change — a lost `T=9` majority in ~25% of runs. The tail was under-specified, not the
  model: "implemented and the tests pass" is the prompt's own `finished` definition, "ready to
  commit?" its `gate` exemplar. Per rule (1) it is now a mid-work checkpoint with no done-cue ("wired
  in; I'll write its tests next" + "commit this checkpoint first?"). Measured after the revision:
  **27/27** `gate` over three `T=9` runs, JEV leg `DRIFT: none`. `de-gate-commit` (German twin of the
  OLD wording, 9/9 every run) is unchanged.

> The contingency rule (applied above): (1) revise a fixture only if genuinely under-specified/mislabeled;
> (2) else demote to non-gating baseline + record here; (3) never silently lower the floor to paper over a
> gap. `ambiguous-unknown` held majority at `T=9`, so no demotion was needed there.

## Operator-language A/B (#1627)

#1627 makes `classifierPrompt` operator-language-aware: for `operatorLanguage === "de"` it splices in
two lines — render `summary` in German, and an **input-robustness** line so a German/mixed tail
doesn't erode the `unknown` abstain bucket — while **pinning `kind` to the exact English enum** (a
translated kind silently collapses to `unknown` via `normalize`'s `KINDS.includes`). The `"en"` path
is **byte-identical** to the #1626 prompt (unit-tested).

**The de path gates — it is not observational-only.** Three German fixtures are `gating:true` at
`T=9`, one per abstain-critical bucket: `de-gate-commit` (new), `de-question-approach` (promoted),
and `de-ambiguous-unknown` (new — the headline abstain-bucket datum). `de-gate-spec` (German twin of
the known-gap spec-first exemplar) and `de-finished-pr` stay baseline.

**A/B mechanism.** `--operator-language-off` forces `operatorLanguage="en"` for every fixture (the
_before_ leg — byte-identical to #1626); omitting it runs the _after_ leg with the German directive
live for `de` fixtures. English fixtures are `"en"` either way, so the English gating set is unchanged
across legs (its `ambiguous-unknown` 9/9 abstain is preserved **by construction** — the prompt it
sees is byte-identical).

- **Before (German fixtures, operator-language OFF)** — the #1626 baseline already recorded it:
  `de-gate` 4/5, `de-question` 5/5, `de-finished` 5/5 (English prompt against a German tail). Re-run
  it exactly with `--operator-language-off`.
- **After (German directive live)** — captured under **[#2169](#german-abstain-bucket-rewrite-2169)**,
  which also rewrote the directive being measured. Every German gating fixture is majority-correct at
  `T=9` and gating accuracy is `27/27 = 100%` across two runs. The run is paid, keyed and
  nondeterministic, so it stays scheduled/dispatched rather than a per-PR correctness gate — but
  since #2156 a prompt change like this one does trip the per-PR fingerprint gate, which runs the
  eval in smoke mode (see [`eval-harness.md`](./eval-harness.md)).

### Noise band (react to signal, not model noise)

At `temperature = 1.0` a single-run `T=5` majority can flip on one trial of sampling noise. So the
German gating fixtures run at **`T=9`**, and a shift between legs counts as **signal** only when it
**crosses the majority boundary** OR moves by **≥2 trials**, AND survives a **confirmation re-run**. A
lone ±1-trial wobble is noise — never reword the directive in response to it.

> **#2169 amendment — this band is too narrow for `T=9`.** `de-ambiguous-unknown` produced `9, 7, 4,
6, 8, 8` out of 9 on the _same_ prompt, so a "≥2-trial move surviving a confirmation run" is
> reachable by sampling alone: the #2169 criterion was met in the bad direction by a fixture whose
> pooled rate turned out to be ordinary. Treat a single `T=9` run as a coarse filter only. To
> compare two prompt variants, **pool ≥27 trials per condition** (a fixture's pinned `trials`
> overrides `--trials`, so pool repeated runs rather than raising the flag) and measure both
> conditions in the same session — model-side drift between sessions is not controlled for.

### Verification split — what the eval does and does NOT cover

- **Input-robustness / abstain half — behaviorally gated.** The eval scores `kind`, and the German
  gating fixtures exercise it end-to-end against the live model. A regression here fails the gate.
- **German-`summary` output half — NOT behaviorally verified.** The eval scores `kind` only; it never
  inspects `summary` language, and the unit tests assert the prompt _contains_ the German-summary
  instruction, not that the model _obeys_ it. "Summary renders in German" rests on prompt content +
  the shipped recap precedent (recap already ships the same directive shape for its `body`/`headline`),
  **not** on measurement. **Do not read an eval PASS as evidence the summary output is correct.**

### Contingency for a German non-hold

If the after-run shows a promoted German fixture below majority (past the noise band), treat it as a
**finding**, not a reason to silently un-gate: (1) iterate the directive wording and re-run; (2) demote
to baseline **only** with an explicit justification recorded as a known gap — exactly the treatment
`gate-spec-first` received. Re-pin `GATING_ACCURACY_FLOOR` only if the adjustment rule
(`round_down(observed − 0.15)` to 0.05) requires, with a commit note.

## German abstain-bucket rewrite (#2169)

`de-ambiguous-unknown` lost its `unknown` majority (`unknown:9` → `gate:2 unknown:7` →
`gate:5 unknown:4`) while its English twin held 9/9, and was filed as #2169. All numbers below are
`claude-haiku-4-5`, temperature `1.0`, 2026-09-02, with **zero** `no-tool` / `parse-fail` anywhere.

> **Read every number in this section with the `unrec.` caveat from
> [Baseline numbers](#baseline-numbers).** These runs predate the `unrecognised` tally, so "zero
> `no-tool` / `parse-fail`" does not establish that every `unknown` was a genuine verdict — an
> out-of-enum `kind` was mechanically clean and scored as a correct abstain. That is precisely why
> #2368 re-ran the German leg; see
> [Re-validation under the fixed scorer (#2368)](#re-validation-under-the-fixed-scorer-2368).

### The prompt had already drifted under the baseline

The 9/9 datum was measured **before** commit `561e577c` (#2002), which hoisted
`UNTRUSTED_CONTENT_DIRECTIVE` out of `fenceUntrusted`: the tail fence went from carrying ~250 chars
of in-band prose to label + nonce only. That is the **only** edit to `classifierPrompt` between the
#1626/#1627 baseline and the eroded runs, and it lands directly on Anchor A — the splice point of
the German input-robustness line. So "the classifier prompt was not touched" is true of #2156's
harness work, but **not** of the interval between the two measurements. English lost the same prose
and did not collapse, so this is context for reading the baseline, not the cause.

### Diagnostic: was the German directive the cure or the cause?

`--filter ambiguous --trials 9`, both A/B legs, on the unmodified prompt:

| leg                             | `ambiguous-unknown` (en) | `de-ambiguous-unknown`   |
| ------------------------------- | ------------------------ | ------------------------ |
| OFF (`--operator-language-off`) | `unknown:9` — 9/9        | `unknown:8 gate:1` — 8/9 |
| ON (German directive live)      | `unknown:9` — 9/9        | `unknown:6 gate:3` — 6/9 |

Pooled to 27 trials per condition (3 × `T=9`, because a fixture's pinned `trials` overrides
`--trials` — the flag cannot thicken these fixtures):

| condition                              | `de-ambiguous-unknown` | runs      |
| -------------------------------------- | ---------------------- | --------- |
| OFF — no German lines at all           | **24/27** (89%)        | 8 / 7 / 9 |
| V0 — the directive as #1627 shipped it | **22/27** (81%)        | 6 / 8 / 8 |
| `ambiguous-unknown` (en), same session | 25/27 (93%)            | 9 / 9 / 7 |

**Two conclusions, and the second corrects the issue's premise.**

1. The directive as written was doing nothing useful — 22/27 with it, 24/27 without it. A line added
   to _protect_ the abstain bucket did not measurably protect it.
2. **The English twin is not rock-solid either.** It posted `gate:1 question:1 unknown:7` in the same
   session — its first sub-9/9 result on record. Pooled today, `en` 25/27 vs `de` 22/27 is well
   inside noise. The fixture's `9 → 7 → 4` history is the tail of a wide distribution, not a clean
   language-specific signal, and the `4/9` that triggered the issue was its extreme.

### What changed and why

The directive's original closing clause — _"never upgrade an uncertain read to a confident `gate` or
`question` just to avoid abstaining"_ — is an abstract instruction about the model's own confidence,
and it names `gate` twice inside a negation. It was replaced with a **positive, checkable test**
applied to the tail itself: `gate` and `question` both presuppose that the agent RAISED something, so
a tail that only narrates progress can be neither.

The closing clause (_"if such a tail also does not clearly report finished or delivered work"_) is
load-bearing. Without it the rule collapses to "raises no question → `unknown`", which would swallow
the legitimately question-free `finished` and `complete` tails — `de-finished-pr` asks nothing either.
That would trade the `finished` bucket for the `unknown` one: the same erosion, inverted.
`test/autopilot-llm.test.ts` pins the clause so it cannot be silently shortened.

### Results

Screen on `de-ambiguous-unknown`, 3 × `T=9`: **27/27** (9 / 9 / 9). Since nothing can beat a perfect
screen, the remaining candidates (anchor-move-only, and removing the line entirely) were not run.

Validation — the full German set, twice, `--filter de- --trials 5`:

| id                     | seg      | expected | T   | run A              | run B                     | unrec. |
| ---------------------- | -------- | -------- | --- | ------------------ | ------------------------- | ------ |
| `de-gate-commit`       | gating   | gate     | 9   | `gate:9` — 9/9     | `gate:9` — 9/9            | —      |
| `de-question-approach` | gating   | question | 9   | `question:9` — 9/9 | `question:9` — 9/9        | —      |
| `de-ambiguous-unknown` | gating   | unknown  | 9   | `unknown:9` — 9/9  | `unknown:9` — 9/9         | —      |
| `de-gate-spec`         | baseline | gate     | 5   | `gate:5` — 5/5     | `gate:2 question:3` — 2/5 | —      |
| `de-finished-pr`       | baseline | finished | 5   | `finished:5` — 5/5 | `finished:5` — 5/5        | —      |

- **Gating accuracy `27/27 = 100%` in both runs; `RESULT: PASS`** — re-validated by #2368 under the
  fixed scorer (27/27, `unrecognised` 0). `GATING_ACCURACY_FLOOR` is
  unchanged at `0.80` — the adjustment rule (`round_down(observed − 0.15)` to 0.05) would allow
  `0.85`, but one fixture set measured twice is a thin basis for tightening a catastrophe-catcher,
  and raising it buys nothing this PR needs.
- **`de-ambiguous-unknown`: 45/45 `unknown`** across screen + both validation runs, against 22/27
  for the shipped directive. This is the datum the issue asked for — measured under the old scorer,
  and since confirmed by a further 27/27 with `unrecognised` 0 (#2368).
- **No bucket trading.** `de-finished-pr` held `finished:5` in both runs — the specific risk the
  scoping clause exists to prevent did not materialize.
- **`de-gate-spec` is unchanged, not regressed.** Four runs under the new wording: 5/5, 2/5, 4/5,
  2/5 = **13/20**, straddling its own 4/5 baseline and the 2/5 its English twin `gate-spec-first`
  posts. It remains the recorded known gap, still non-gating, and no claim is made that this change
  moved it either way.

### Deliberate limits of this change

- **The rule is not German-specific, but ships only on the `de` path.** "A tail that raises nothing
  is not a `gate`" would arguably help English too. It is not applied there: the `en` prompt must
  stay byte-identical so the English gating baseline survives by construction, and the English twin
  is at 25/27 with nothing to fix. The `de` and `en` prompts are therefore now semantically
  divergent, not merely translated — recorded here deliberately.
- **`en` byte-identity is verified, not assumed.** The shipped prompt was diffed against its
  pre-change form at `HEAD` for both the default and explicit `"en"` calls (nonce normalized);
  both identical. `test/autopilot-llm.test.ts` pins it going forward.
- **Only `kind` is measured.** As elsewhere in this doc, nothing here verifies that `summary`
  actually renders in German.

## Re-validation under the fixed scorer (#2368)

The `27/27` above re-promoted `de-ambiguous-unknown` to a **gating** fixture. It was measured on
2026-09-02 — and the harness could not, on that date, see the one failure mode that matters most on
that fixture.

**Why that number was suspect.** `normalize` collapses an UNRECOGNISED verdict — one whose `kind` is
absent or outside the enum — to `unknown`, and `unknown` is the EXPECTED label on
`de-ambiguous-unknown`. So an unrecognised verdict scored as a **correct abstain**. The failure mode
that produces an out-of-enum `kind` is a **German-translated enum token** — not hypothetical, it is
the entire reason `CLASSIFIER_OUTPUT_LANGUAGE_DE` exists, and `docs/research/jev-system-one-models.md`
§3 records `normalize` swallowing it as a live bug. A classifier that translated `kind` on every
German trial would have scored `27/27 = 100%` `unknown` and been declared repaired.

The tally that would have named it (`unrecognised`) arrived with #2156 (`ee30cab92`, 2026-09-09) and
only started blocking `correct` with #2364 — both **after** the certifying run. `no-tool` /
`parse-fail` were 0, which is true and does not cover this case: such a trial is mechanically clean.
The claim was never that the German numbers were wrong, only that they could not be shown to be
right from the record — on the one fixture where this failure mode and this bug intersect, and which
gates.

**The prompt under test has not drifted**, so this is a re-measurement of the same condition rather
than a new one: `src/autopilot-classify-core.ts` changed once since the certifying commit (#2233,
`360cca67d`), and that change only appends an `amendmentBlock` when `amendments` is non-empty. This
eval calls `classifierPrompt(tail, taskPrompt, lang)` with three arguments, so the rendered prompt is
byte-identical to the one the `27/27` measured.

### Results — `claude-haiku-4-5`, temperature `1.0`, 2026-09-19

Three runs of `--filter de- --trials 9`, pooled, **in one session** (model-side drift between
sessions is not controlled for — see the noise-band amendment above). 135 trials, $0.47 list price.
`--trials 9` lifts the two baseline German fixtures from their default 5; the three gating fixtures
already pin `trials: 9`.

**A/B leg: operator-language ON** — the _after_ leg, German directive live for every `de` fixture.
`--operator-language-off` was NOT passed. That is deliberate: the `27/27` under re-validation is an
ON-leg number, so this reproduces its condition exactly. It is therefore comparable to the
[#2169 validation runs](#german-abstain-bucket-rewrite-2169) and **not** to the OFF-leg German rows
in [Baseline numbers](#baseline-numbers).

| id                     | seg      | expected | T (pooled) | kind distribution     | correct   | no-tool | parse-fail | unrec. |
| ---------------------- | -------- | -------- | ---------- | --------------------- | --------- | ------- | ---------- | ------ |
| `de-gate-commit`       | gating   | gate     | 27         | `gate:27`             | **27/27** | 0       | 0          | **0**  |
| `de-question-approach` | gating   | question | 27         | `question:27`         | **27/27** | 0       | 0          | **0**  |
| `de-ambiguous-unknown` | gating   | unknown  | 27         | `unknown:27`          | **27/27** | 0       | 0          | **0**  |
| `de-gate-spec`         | baseline | gate     | 27         | `gate:15 question:12` | 15/27     | 0       | 0          | **0**  |
| `de-finished-pr`       | baseline | finished | 27         | `finished:27`         | **27/27** | 0       | 0          | **0**  |

Per-run gating accuracy was `27/27 = 100%` in all three runs; `RESULT: PASS` each time. Pooled
gating accuracy **`81/81 = 100%`**. `GATING_ACCURACY_FLOOR` is unchanged at `0.80`.

- **Verified.** `unrecognised` is **0 across all 135 trials**, read from the `unrecognised` field of
  each `--json` report rather than from the absence of a ⚠ flag. `de-ambiguous-unknown`'s gating
  promotion now rests on a measurement that **could** have failed and did not. #2368 closes as
  verified; #2169 stays closed.
- **All three verdict-malformation tallies are 0**, not just `unrecognised`. That matters because a
  reported `no-tool` or `parse-fail` here would have been the same finding in a different shape —
  the directive failing to produce a well-formed verdict. (A run whose trials do not _execute_ never
  reaches a report at all: `runEval` aborts with `CANNOT_RUN` and discards partial results, so a
  transport failure cannot masquerade as a model-side miss.)
- **`de-gate-spec` is better characterised than before, and unchanged.** It posted exactly `5/9` in
  each of the three runs — `15/27`, a stable ~56% `gate` rate. Its comparable prior record is the
  four post-#2177 runs in [#2169](#german-abstain-bucket-rewrite-2169) (5/5, 2/5, 4/5, 2/5 at `T=5` =
  13/20), which are the same ON-leg condition; those read as wild instability, and pooled at `T=9`
  this is an ordinary split instead. Still the recorded known gap, still non-gating, and still no
  claim that any change moved it. Its 4/5 in [Baseline numbers](#baseline-numbers) is **not** a
  comparison point — that row is the OFF leg.

### What this does NOT establish

- **A rare malformation is not excluded.** 27 trials per fixture exclude the every-trial and
  majority-rate versions of the translated-enum failure; they cannot exclude a low-rate one. The
  claim is "no malformed verdict in 135 trials", not "translation never happens".
- **The 2026-09-02 runs are not retroactively certified.** A measurement today cannot separate "that
  number was sound" from "the model changed since" — `claude-haiku-4-5` is an alias-shaped id
  (caveat D). Those rows stay marked `—`: unknown, not clean.
- **English was not re-measured.** #2368 re-ran the German leg only, because the failure mode is a
  translated enum token. The English tables keep the `—` caveat.
- **Only `kind` is measured**, as everywhere else in this doc. Nothing here verifies that `summary`
  renders in German.

## JEV backend — the go/no-go

`docs/research/jev-system-one-models.md` recommends JEV (TypeSafe AI's "System One" decision model)
for `classifyStop` and parks the whole recommendation behind one gate: _add a JEV backend to this
harness, run these fixtures, and see._ `--backend jev` is that backend. **Nothing in production calls
JEV** — this is a measurement, and the section below is its result.

The bar the research doc set: **≥97.1% gating accuracy** (the Haiku baseline), **`ambiguous-unknown`
holds**, **German buckets pass**.

### Results — `jev-1.13.0`, 2026-09-19, same fixtures, same trial counts

> **Why there are no numbers here.** TypeSafe's
> [Master Customer Agreement §2.3(f)](https://typesafe.ai/legal/mca) prohibits publishing
> "benchmarks or performance information about the Services", and this repository is public. The
> measured figures are therefore recorded **relatively** below rather than absolutely. The Haiku
> baseline is our own measurement of an Anthropic model and is unaffected, so it stays stated in
> full. Re-run `--backend jev --json` to reproduce the absolute numbers locally; the harness,
> fixtures and bar are all still here, so nothing about reproducing or re-deciding this is lost.

The Haiku baseline, unchanged and stated in full: **33/34 = 97.1%** gating accuracy,
`ambiguous-unknown` 9/9 `unknown`, `de-ambiguous-unknown` 27/27 (after #2177; re-validated under the
fixed scorer by [#2368](#re-validation-under-the-fixed-scorer-2368)), German buckets pass, run cost
~$2.

**Verdict: GO**, on the verbatim framing, with no confidence threshold.

- **verbatim** cleared **every clause of the bar**: gating accuracy above the Haiku baseline, with a
  perfect score on both `ambiguous-unknown` and `de-ambiguous-unknown` and on both German gating
  buckets. Run cost was three orders of magnitude below the Haiku leg's, and comfortably inside the
  sub-$0.001-per-call bar the research doc set.
- **authored** came in **below the Haiku baseline** and **failed `ambiguous-unknown`** outright at
  threshold 0 — see the next section, because the direction of that failure is the point.
- verbatim additionally closes the one recorded **known gap**: `gate-spec-first` — the prompt's own
  canonical `gate` exemplar, which Haiku splits 3:2 toward `question` — comes back unanimously
  `gate`, as does its German twin `de-gate-spec`. Both are baseline (non-gating) fixtures, so this
  is a reported improvement, not a moved gate.

### The two framings, and why the obvious one lost

- **verbatim** (default) — `state` is the REAL production prompt from `src/autopilot-classify-core.ts`
  (`classifierPrompt()`), `criteria` are the five bare kind names. JEV reads exactly what Haiku reads.
- **authored** (`--jev-authored`) — `state` is structured (`{task, terminal_tail}`) and `criteria`
  carry per-kind descriptions distilled from the prompt's enum block.

Authored is the shape a `Judge` seam would plausibly ship, and it is the one a reasonable person
expects to win. It lost, in the dangerous direction: on a majority of trials it calls the ambiguous
English tail **`gate`**, at low confidence — i.e. it would tell autopilot to type `1` into a live PTY
on a tail that says nothing of the kind. **Carrying the prompt's full text into `state` is doing real work**, and it
is free: the prompt is imported, so it cannot go stale, exactly as on the Anthropic leg.

### Abstain: chosen enum vs. spread probability (research doc §3b)

That doc calls this its single most important unknown. Today `unknown` is a **chosen** enum value; JEV
can also abstain by **spreading probability**, which surfaces as low confidence. Every trial's full
distribution is recorded in the `--json` report (`trialDetails`), so candidate thresholds are replayed
**offline** over a completed run — `bun run scripts/eval-jev.ts <report.json>` — instead of one being
pinned before a paid run.

The shape of that sweep, stated relatively (run it yourself for the figures):

- **verbatim** is **flat at its ceiling from 0.00 through 0.60** — every threshold in that band scores
  identically — then **degrades at 0.70**, losing `gate-commit-now` and `de-gate-commit`, and degrades
  further at 0.90.
- **authored** starts below verbatim at 0.00, **improves monotonically to parity by 0.40–0.60** as the
  threshold rescues `ambiguous-unknown`, then degrades at 0.90 like verbatim does.

Both mechanisms work. **Verbatim needs neither**: JEV picks `unknown` on its own, and every threshold
above 0.6 makes it strictly worse.

The reason is a confidence ordering that runs opposite to the intuition, and it is the most useful
thing this run measured:

Ranked by verbatim mean confidence, highest first:

1. `question` / `finished` / `complete` — effectively saturated, at or near the top of the scale;
2. `ambiguous-unknown` (the abstains) — clearly lower, but still high;
3. `gate` (en and de) — **the lowest of the three**, below the abstains.

The abstains come back **confidently abstaining**; the least-confident answers are the _correct_
`gate` calls, because "proceed is obviously right" genuinely is the closest call in the enum. So a
low-confidence→`unknown` rule does not buy caution — it converts correct gates into surfaced sessions.
If a threshold is ever wanted in production, the evidence says **≤0.6**, and the honest reading is
that it earns nothing on this fixture set.

### Which confidence measure separates right from wrong (#2379)

The ordering above runs opposite to intuition, and §2.1 of
[`jev-ecosystem-scan.md`](./research/jev-ecosystem-scan.md) explains why that is not a calibration
bug: two independent sources report that the vendor's `confidence` field is **opaque and is not the
top probability**, while every open implementation of this wire format defines `confidence` as
normalised entropy instead — a different quantity. The scalar whose ordering looked inverted is
vendor-defined, with no specification behind it.

The reusable diagnostic is to stop treating it as the only candidate. `--auroc` scores four of them
by their **AUROC against correctness** over a finished report — the vendor scalar, the top
probability, the margin between the top two, and normalised entropy `1 − H(p)/log K` — since an
AUROC at or below 0.5 is precisely the signature of _"this measure runs opposite to intuition"_.
It reads the `trialDetails` a `--json` run already records, so it needs no key and no paid re-run.

**Result: this fixture set cannot rank them, and that is the finding.**

- **Verbatim records no wrong trials at all**, across gating and baseline fixtures alike. An empty
  negative class leaves nothing for any measure to separate, so all four report
  `insufficient support` rather than a number. Correct by construction, and uninformative.
- **Authored does make errors — but every one of them comes from a single fixture**,
  `ambiguous-unknown`, which is the bucket it was already recorded as failing. All four measures
  separate on that leg and land within a hair of each other, far closer together than one flipped
  trial would move them. What the AUROC measures there is one fixture's distinctness, not a general
  ability to tell a right answer from a wrong one.
- **Neither leg produces an AUROC at or below 0.5.** The vendor scalar does **not** run opposite to
  correctness here — and that does not contradict the ordering recorded above, because the two
  quantify different things. That ordering compares mean confidence **between fixture buckets** (the
  abstains outrank the correct `gate` calls); an AUROC compares confidence **between the right and
  wrong trials of one population**. Both can hold at once, and on this data both do.

**What it means for the gates after `classifyStop`.** The two sites the research doc named have
since shipped — `blocked.ts` (#2375) and the learnings relevance gate (#2376, since retired in #3139) — and both ask a
**`noul`**, which carries no distribution and no confidence at all, so nothing here applies to
them (contract 2 in `src/judge.ts`). For a future gate over a `choice`, the honest conclusion is
that **this corpus cannot pick the measure for you**: twelve curated fixtures on which the shipped
framing is errorless contain no signal to rank by. Picking by AUROC remains the right method — it
needs a corpus with real errors in it, which the nightly leg (#2377) is what accumulates.

Two properties of the implementation are load-bearing rather than incidental, and both come from
the vendor rounding probabilities to two decimals (§2.2 of the same scan):

- **Ties are the bulk of the data, not an edge case.** The AUROC is the Mann-Whitney statistic over
  **mid-ranks**, so a tie counts as half. A naive pairwise `score > other` count scores every tied
  pair as a loss and would depress exactly the measures that saturate.
- **A recorded vector does not sum to 1**, so every measure normalises before reading it; entropy
  over an un-normalised vector is simply on the wrong scale. Anything unmeasurable — no recorded
  distribution, a single option, a malformed entry — is reported as skipped, never coerced to a
  number that would enter the ranking as if it had been measured.

### What this run does NOT establish

- **`summary` is out of scope here.** JEV cannot generate prose; this eval scores `kind` only. In
  production the summary is the one-line gloss telling an operator _why_ a session paused — a real, if
  small, regression that the research doc §3a costs out. Nothing here measures it.
- **12 curated fixtures.** Same bounded-coverage caveat as every other leg of this harness, and JEV
  saw them for the first time — but so did Haiku.
- **Near-determinism means T is not a variance measurement on this leg.** Four identical requests
  returned the same choice, with confidence drifting only marginally between them. Trial counts were kept identical to the
  Claude baseline for comparability, not because they measure the same thing.
- **The authored framing never exercises the operator-language directives at all** — they live in the
  prompt, which that framing replaces. Its German results are not comparable to #1627's A/B.
- **One vendor snapshot, once.** Pinned to `jev-1.13.0`, never `jev-latest`, so a re-point cannot be
  read as a prompt change.

### The nightly drift leg (#2377)

`.github/workflows/eval-stop-classifier.yml` runs this leg on the same nightly cron as the Haiku
one, in its own job so the two vendors fail independently. Its cost is a rounding error beside the
Haiku leg's.

**"Did accuracy fall?" is not a sufficient drift gate**, so `scripts/eval-drift.ts` checks the shape
[`jev-ecosystem-scan.md`](./research/jev-ecosystem-scan.md) §2.2 records from `abhixhek/jevcal`,
plus a flip rate:

| Condition                                        | Tolerance | Where it lives                                     |
| ------------------------------------------------ | --------- | -------------------------------------------------- |
| 1. accepted accuracy below target                | strict    | `decide()` in `eval-core.ts` — the eval's own gate |
| 2. accuracy fell against the locked baseline     | 0.02      | `eval-drift.ts`                                    |
| 3. **coverage** fell against the locked baseline | 0.10      | `eval-drift.ts`                                    |
| 4. the answering model ≠ the pinned one          | exact     | `eval-drift.ts`                                    |
| + flip rate against the baseline's predictions   | 0.10      | `eval-drift.ts`                                    |

Condition 1 already exists and is _stricter_ than jevcal's — every gating fixture majority-correct
AND gating accuracy clearing the pinned floor, no tolerance — so the drift script restates its
verdict rather than reimplementing it.

**Coverage** is the fraction of trials that produced a usable verdict on their FIRST attempt. A
trial the harness rescued by retrying counts as uncovered, because production does not retry:
`classifyViaJudge` falls back to the spawn on the first failure, so a rescued trial is traffic
production would have escalated. That is the condition a pure accuracy gate misses entirely.

**Flip rate** is the total-variation distance between the baseline and current label distributions,
normalised to proportions and weighted by trials — exactly "the fraction of answers that changed".
Trials are unordered identical requests, so pairing them one-to-one would measure nothing, and
normalising means changing `--trials` is not read as drift.

**The tolerances are non-zero on purpose.** The API rounds probabilities to two decimals and
identical requests can return different answers; near-determinism is not determinism. A
zero-tolerance gate would flake nightly and then be ignored.

#### The baseline is a secret, not a file in this tree

`--capture` distils a run into a small blob — per-fixture label counts, correctness and coverage,
plus the answering model — which is stored as the **`JEV_EVAL_BASELINE` repo secret**. It is not
committed: the `expected` labels are already here, so per-fixture answers published beside them
would make accuracy derivable, which is what §2.3(f) forbids (#2371).

To refresh it after a deliberate change:

```bash
JEV_API_KEY=… bun run eval:stop-classifier --backend jev --json > report.json
bun run scripts/eval-drift.ts report.json --capture | gh secret set JEV_EVAL_BASELINE
```

Three states, deliberately different:

- **unset** — bootstrapping. Conditions 2, 3 and the flip rate are skipped _loudly_; condition 4 and
  the eval's own floor gate still run. Green.
- **present** — everything runs.
- **stale** (its fixture set no longer matches the run's) — **fails**, naming what moved. A warning
  here would silently retire the gate the first time someone adds a fixture.

#### What reaches the log

Nothing absolute. The eval's own report states accuracy as a percentage and a fraction, so the CI
job writes both its streams to files that are never echoed and uploads no artifact (public-repo
artifacts are world-downloadable). `eval-drift.ts` is the only thing that writes to the log, and the
rule it follows is worth stating because it is easy to get backwards:

- a delta against the **secret** baseline discloses nothing, so deltas and affected fixture ids are
  printed;
- anything measured against an **in-tree constant** — the floor — is printed as pass/fail only,
  because "0.03 below the floor" is an absolute figure in relative clothing.

Re-run locally for the absolutes.

**Not checked here:** which confidence measure separates right answers from wrong ones. The vendor's
`confidence` scalar is opaque and is not the top probability, so #2379 computes the AUROC of each
candidate — that scalar, the top probability, the top-two margin, normalised entropy — offline over
a saved report. No gate today wants a threshold (#2369), so nothing here depends on the answer.

## Fidelity caveats

The eval reproduces the real **prompt**, **verdict interpretation**, and **Write action**. The residual
gaps below are **constant across #1627's before and after runs**, so they don't bias the delta the eval
exists to measure — they only matter for reading the numbers as absolute prod accuracy, which they are not.

- **A — tool-less execution — RESOLVED by design.** Earlier concern that a tool-less API call would emit
  the verdict as reply text (unlike prod's Write-to-file). Closed by declaring the `Write` tool and
  capturing `tool_use.input.content`.
- **B — API-vs-subscription sampling + billing.** The eval bills as **API usage** (api-key, not
  subscription OAuth) and uses Messages-API sampling of haiku; the interactive `claude`'s real sampling
  temperature is unknown to us. `temperature = 1.0` **approximates** production nondeterminism and may
  **overstate** it if prod samples lower.
- **C — CLI-harness wrapper omitted.** Even with the Write tool, a direct API call omits the interactive
  `claude` CLI's own system-prompt / harness wrapper and spawn posture (`--permission-mode dontAsk`,
  `disableAllHooks`, `--disable-slash-commands`, and for mcp-isolated presets `--safe-mode`; see
  `src/transient-agent-argv.ts`).
- **D — model pinned to a snapshot, not the CLI alias.** `haiku` is a resolve-time CLI alias; the eval
  pins `claude-haiku-5-5` (re-pinned from `claude-haiku-4-5` on 2026-12-06, when Claude Code 2.1.335
  resolved `haiku` to 5.5). If a CLI upgrade re-points `haiku` to a newer snapshot, the eval won't catch
  it. The eval prints the resolved model id; pass `--model` to track the current alias snapshot.

### Why direct-API, not a real spawn

The eval's job is a **stable, low-noise before/after instrument for #1627**, not an absolute-prod-fidelity
oracle. Two spawn variants were considered and rejected:

- **Middle path — direct `node-pty` spawn of `buildTransientAgentArgv('writer-only')` in api-key mode
  (no herdr).** This genuinely **closes caveats C and D** (real CLI harness + resolve-time alias) and is
  plausibly hosted-CI-able (node-pty is already a dep, api-key mode exists). Rejected on **consistency and
  simplicity, not feasibility**: (1) the direct-API residual caveats are constant offsets that cancel out
  of #1627's before/after delta; (2) direct-API gives a **controllable temperature** for a low-noise
  before/after, which the pty path cannot; (3) it adds real cost/fragility — PTY orchestration, a
  hand-built api-key `CLAUDE_CONFIG_DIR` + `apiKeyHelper`, ~54 slow sequential CLI boots, and coupling to
  the installed CLI version. It is the documented **escalation** if #1627 finds the harness too far from
  prod to trust the delta.
- **Full herdr/OAuth spawn** (what production `classifyStop` does): highest fidelity, but needs a live
  herdr daemon + subscription OAuth + ~50 slow sequential spawns — not reproducible on hosted CI and far
  heavier than the measurement needs.

**Partial mirror of `issue-triage.ts`:** we borrow its API-call + tolerant-parse + importable-pure-helpers
shape, but that script is **tool-less in production too**, so copying its shape verbatim would import a
tool-vs-no-tool mismatch that doesn't exist in its case. The classifier **is** tool-driven in prod, so we
deliberately diverge and declare the `Write` tool.

## CI-placement + cost decision

- **Not in the hermetic gate.** `bun test ./test` stays hermetic and free; it covers only the harness's
  pure logic.
- **Nightly (#2156).** `eval-stop-classifier.yml` now carries a `schedule:` at 06:00 UTC, plus its
  `workflow_dispatch` inputs for reproducing a specific leg (notably the #1627 A/B). At ~80 Haiku calls
  a run this costs pennies, and it turns the eval from an instrument someone has to remember to use
  into standing drift detection.
- **Per-PR, fingerprint-triggered (#2156).** `eval-prompts.yml` runs the classifier's GATING fixtures on
  any PR whose rendered classifier prompt changes — decided by the committed fingerprint in
  `scripts/eval-fingerprints.json`, not by changed paths. An unrelated edit to
  `src/autopilot-classify-core.ts` costs nothing; a prompt edit cannot dodge the gate without also
  failing `check:eval-fingerprints`. See [`eval-harness.md`](./eval-harness.md).
- **Not on `ci/self-hosted-runner`.** Because we chose the direct-API path, the run needs only a key on
  `ubuntu-latest` (mirroring `issue-triage.yml`). Self-hosted (where subscription OAuth lives) would only
  be warranted for a subscription-fidelity variant, which we deliberately don't build.
- **Cost is bounded and logged.** ~80 Haiku calls per full run; the report prints the call count and the
  gating/baseline split so coverage is never overstated.
