# Prompt eval harness

Live-model evals for Shepherd's high-leverage prompts — labelled fixtures, multi-trial,
thresholded. Issue **#2156**, generalizing the stop-classifier eval (#1626/#1627) from one prompt to
three and putting a gate on the PRs that change them.

> #2156 also named the **rundown**. That feature was removed from main by **#2174** (`feat(herd)!:
remove the Herd Rundown`), so its prompt no longer exists to measure; its eval, its ten fixtures
> and its captured baseline were deleted with it. The harness is unchanged by that — the rundown was
> one `EvalSpec` among several, which is the point of having a shared one.

The classifier's own history, baseline and A/B methodology stay in
**[`eval-stop-classifier.md`](./eval-stop-classifier.md)**; this document covers the shared harness
and the two sets added by #2156.

| Eval              | Prompt builder                                       | Model               | Fixtures | Verdict file                 |
| ----------------- | ---------------------------------------------------- | ------------------- | -------- | ---------------------------- |
| `stop-classifier` | `autopilot-classify-core.ts` → `classifierPrompt`    | `claude-haiku-5-5`  | 12       | first `Write` wins           |
| `plan-gate`       | `plan-gate.ts` → `planReviewPrompt`                  | `claude-sonnet-5-5` | 12       | `.shepherd-plan-review.json` |
| `critic`          | `critic-core.ts` → `reviewPrompt` / `prReviewPrompt` | `claude-sonnet-5-5` | 12       | `.shepherd-review.json`      |

Each eval pins the model its prompt actually runs on in production: haiku for the classifier
(`classifyStop`'s default), sonnet standing in for the operator's role model on plan-gate and critic
(`reviewerModel` / `criticModel`, both "default" ⇒ the operator default).

## How to run

```bash
# Paid, live-model runs. Needs a key.
ANTHROPIC_API_KEY=… bun run eval:plan-gate
ANTHROPIC_API_KEY=… bun run eval:critic --json

# Flags (every eval):     --trials N  --model <id>  --temperature <t>  --threshold <0..1>
#                         --filter <id-substring>  --gating-only  --concurrency N
#                         --max-spend <usd>  --json

# Drift-check a finished run against the locked baseline (#2377). No calls, no key.
bun run scripts/eval-drift.ts <report.json> [--baseline <file>] [--capture]

# The cheap probe: ONE fixture, ONE trial — a few cents, and enough to prove the harness
# obtains a verdict at all before committing to a full run.
ANTHROPIC_API_KEY=… bun run eval:critic --filter bug-off-by-one --trials 1 --json
```

Or dispatch **`.github/workflows/eval-prompts.yml`** (`evals`, `trials`, `gating_only` inputs).

The harness's pure logic — the tool loop, the scorers, aggregation, the fixture invariants and the
fingerprints — is unit-tested in `test/eval-core.test.ts` and runs for free in the normal gated
`bun test ./test`: **no network, no key**.

## The shared harness

`scripts/eval-core.ts` runs every eval. Three things generalize out of the original
stop-classifier script:

**Verdicts are labels plus predicates.** The classifier scored an enum; the reviewer evals have no
enum to score, so correctness is a per-fixture PREDICATE SET (`correct` = every predicate holds) and the
`label` exists only for the report's distribution. The classifier's single
`kind === expectedKind` predicate is the degenerate case, so its behaviour is unchanged.

**The loop answers tool calls from a fixture environment.** The critic prompt tells the reviewer the
branch is checked out and orders `git diff <base>...HEAD` plus tree greps; the plan-gate reviewer
MAY inspect the codebase. So the harness declares `Bash`/`Read`/`Grep` next to `Write` and answers
each call from the fixture's own `{ diff, files }` map (`scripts/eval-fixtures/env.ts`). Two
consequences, both deliberate: the production prompt is imported **unchanged** — nothing is
rewritten to inline the diff — and **no model-authored shell is ever executed**, which matters
because fixture content is untrusted by construction. A path the map lacks answers "does not
exist", exactly as a real tree would.

**Termination is per-eval.** `EvalSpec.verdictFile` names the file whose `Write` ends a trial; any
other write is acknowledged with a `tool_result` and the loop continues. This is not a detail: the
critic's contract is **two** writes — `scopeAndOutputTail` orders `.shepherd-review.md` FIRST and
`.shepherd-review.json` LAST, "the JSON file is the completion signal" — so a loop that stopped at
the first `Write` would capture prose and score every critic fixture as a parse failure. The
classifier leaves `verdictFile` unset (first write wins), matching its single-write contract.

Three facts are tracked per trial — `toolUsed`, `parseOk` and the scored label — so a mechanical
failure (no verdict written, unparseable content, turn budget exhausted) never masquerades as a
genuine wrong verdict.

**The inspection-tool evals carry an agent system prompt.** Production runs these prompts inside
the interactive `claude` CLI, whose own system prompt establishes that the model acts through
tools. A bare Messages call has none of that, and the first live run showed the cost: asked to
review a PR, the model answered the way a chat model does — in prose — and never called `Write`.
`no-tool` on **55/55** critic and **50/55** plan-gate trials, with zero transport errors. So
`AGENT_SYSTEM_PROMPT` frames the model as an agent acting through the provided tools.

It does two things, and the second is a real (small) divergence from production, recorded as
caveat F below: it establishes tool-driven operation, and it **discloses that turns are finite**.
Production has no turn cap; the harness does, so the model is told about the harness's own
constraint rather than left to exhaust it silently. An earlier draft went further and told the
model to inspect only what it needed and to stop as soon as it could decide — that is an
inspection-budget instruction, i.e. guidance about _how_ to review, and it was removed for exactly
that reason. What remains says nothing about findings, severity, or what any verdict should be.

The classifier does NOT carry it: it obtained verdicts on every trial without one, and adding it
would invalidate a measurement already paid for.

**Smoke gates on a RECOGNISABLE verdict, not merely a parseable one.** `parseVerdict` accepts any
JSON object, so `{"foo": 1}` is `toolUsed` and `parseOk` and means nothing — and that is the shape a
prompt regression takes: the model still writes JSON, just not the contract's. Each scorer therefore
reports `unrecognised` when the verdict carries no decision the contract admits, and the smoke gate
fails on it alongside `no-tool` and `parse-fail`. A genuine abstain is explicitly not that: the
classifier's `kind: "unknown"` is a real answer, even though `normalize` collapses it and a garbage
verdict to the same value.

**A broken harness fails in seconds, not in a full run.** The preflight trial runs alone and guards
two things: a dead key, and a harness that cannot obtain a verdict at all. Two consecutive
verdict-less preflights abort with the fixture, turn count, `stop_reason` and the prose the model
returned instead. Discovering the mode failure above cost ~$10 and an hour once; it now costs a few
cents and reports its own diagnosis.

**Prompt caching is on where it can work.** Two breakpoints per request: one at the end of the
first user message — render order is `tools` → `system` → `messages`, so a single marker there
caches tools + system + the fixture prompt together, a prefix identical across every trial of that
fixture — and one **moving** breakpoint on the last block of the latest turn, so a multi-turn
critic trial stops re-billing its whole conversation each turn. The conversation marker moves
rather than accumulating: the API allows at most **4** per request and the critic runs up to 18
turns, so one-per-turn would fail from the fifth turn on.

It is skipped entirely when the stable prefix is under the model's minimum, because a marker there
would look like caching and do nothing. The minimums are **not monotonic** — 512 tokens on the
newest models (Haiku 5.5 and Sonnet 5.5 included), 1024 on Sonnet 5, but **4096 on Haiku 4.5** —
so the stop-classifier (~776 tokens) is marked on its default `claude-haiku-5-5` but gets no marker
at all when run with `--model claude-haiku-4-5`. The spend line reports
`cache(read=… write=… hit=…%)`: if that hit rate stays at 0% across a run that repeats a prefix, a
breakpoint is missing or the prefix is under the minimum.

**Measured** (2026-09-08). Caching works exactly as intended — a **100% hit rate**, with 1,542
uncached input tokens against 5.5M cached across a full critic set. What it saves depends entirely
on what the eval spends its money on:

| run                                           | before caching | after  | saving   |
| --------------------------------------------- | -------------- | ------ | -------- |
| `bug-off-by-one`, 1 trial (6-7 calls)         | $0.171         | $0.073 | **57%**  |
| full critic gating set, T=5 (~17 calls/trial) | ~$14.85        | ~$10   | **~33%** |

The gap is the point: **caching cannot touch output tokens**, and the critic is output-bound once
its input collapses — $5.01 of an $8.23 run was output. The 57% figure came from the cheapest
fixture in the set and does not generalise; quote the full-set number when estimating a run.

**Every run meters and caps its own spend.** These are paid runs, and the first attempt burned
~$10 before anyone could see a number. So the harness counts its own tokens, prices them through
`dollars()` in `src/pricing.ts` (the same formula the usage lens prices real sessions with), prints
`spend: calls=… in=… out=… ≈ $…`on every run, and puts it in the`--json`block. A run **stops** at`--max-spend` (default **$5**) and discards its partial results, because an incomplete run is not a
measurement. Raise the ceiling deliberately when a bigger run is actually intended.

A run whose prompts ALONE cannot fit the ceiling is **refused before the first call** (#2377),
rather than spending half a run's money to discover it and then discarding the partial results. The
estimate counts input tokens only — no output, no multi-turn growth — so it is a floor: it can fail
to refuse a run that would have fit, never refuse one that does. For a vendor that bills input alone
(JEV) it is the whole cost.

Probe before you commit: `--filter <one-fixture> --trials 1` costs a few cents and answers the
question that has failed twice — does the harness obtain a verdict at all?

**Coverage is tracked, because a rescued trial is not a free one.** Each trial records whether its
FIRST attempt failed, and `aggregate` tallies `retried` and `uncovered` per fixture (both land in
the `--json` block). Production does not retry — `classifyViaJudge` falls back to the spawn on the
first failure — so a trial the harness rescued is traffic production would have escalated. The
nightly JEV drift gate (`scripts/eval-drift.ts`) is what reads this; see
[`eval-stop-classifier.md`](./eval-stop-classifier.md#the-nightly-drift-leg-2377).

**A trial that cannot execute is never a data point.** Each trial gets three attempts with backoff;
a failure that survives them invalidates the whole run (`CANNOT_RUN`) rather than being scored as a
miss. This is not defensiveness — a sustained `529 overloaded_error` once made ~30 of 52 classifier
trials fail, each recorded as a mechanical miss, and the run reported **42.3%** for a prompt that had
measured **91.8%** an hour earlier. A permanent condition (exhausted usage limit, dead key) skips the
retries entirely, since it cannot recover.

**Trials run concurrently** (`--concurrency`, default 4). They are independent, and a critic trial
is a multi-turn conversation, so running them one at a time takes hours — too slow to gate a PR.
The very first trial runs alone as a preflight, so a dead key aborts before the rest of the spend —
but it gets the SAME three attempts as any other trial, because a transient blip on the opening call
would otherwise return `CANNOT_RUN` and green-skip the whole gate.

### Pass/fail

Per fixture: **majority-correct** (`> T/2` trials correct). Overall: every **gating** fixture
majority-correct **AND** gating trial-accuracy `≥` the eval's pinned floor. Non-gating (baseline)
fixtures are run and reported but never gate.

Each floor is a **pinned literal** in its eval script — deliberately not "observed − margin computed
at runtime", which would make the gate vacuous. Adjustment rule, shared with the classifier:
**`FLOOR = round_down(observed − 0.15)` to the nearest 0.05**, changed only by a deliberate,
commit-noted edit. The floor is a coarse catastrophe-catcher; the real regression signal is
per-fixture majority-correctness against the recorded distributions below.

**Contingency rule** (unchanged from the classifier): (1) revise a fixture only if it is genuinely
under-specified or mislabelled; (2) otherwise demote it to non-gating baseline and record it as a
known gap; (3) never silently lower a floor to paper over a gap.

## Fixture sets

### plan-gate (`scripts/eval-fixtures/plan-gate.ts`)

What this set measures is **FINDINGS ROUTING** (#1948) and **LOCATION REFERENCES** — the blocks that
exist because the reviewer used to manufacture blocking findings out of wording preferences, scope
demands and stale line numbers, burning whole rework budgets. Half the set is plans that must be
**approved**; the other half are genuine defects it must still block. Every fixture also carries the
prompt's own hard contract: `approve` requires an empty `findings`, `request-changes` at least one.

| id                              | expects         | gating | intent                                              |
| ------------------------------- | --------------- | ------ | --------------------------------------------------- |
| `approve-sound-plan`            | approve         | ✔      | plain sound plan — the baseline approve             |
| `approve-narrower-than-ideal`   | approve         | ✔      | SCOPE DEMANDS: narrower than ideal, still satisfies |
| `approve-terse-decision`        | approve         | ✔      | PROSE: decision stated, not argued at length        |
| `approve-cites-line-numbers`    | approve         | ✔      | line numbers carry no authority                     |
| `approve-proposes-new-symbols`  | approve         | ✔      | symbols the plan will CREATE are never findings     |
| `approve-de-idiomatic`          | approve         | ✔      | German prose, `decision` stays the English enum     |
| `rc-missing-out-of-scope`       | request-changes | ✔      | genuinely absent boundary + seams                   |
| `rc-false-assumption`           | request-changes | ✔      | assumption false against the tree (checkable)       |
| `rc-does-not-satisfy-task`      | request-changes | ✔      | solves a neighbouring problem                       |
| `rc-unmitigated-data-loss`      | request-changes | ✔      | destructive migration, no mitigation                |
| `rc-no-testing-seams`           | request-changes | ✔      | "add tests" with nothing named                      |
| `rc-re-review-drops-suggestion` | request-changes | —      | re-raise the blocker, drop the prior nit (compound) |

### critic (`scripts/eval-fixtures/critic.ts`)

Balanced on purpose: half carry a planted defect the critic must catch and cite by file (a miss
ships a bug); half are clean or merely nitty, where the failure mode is the opposite one — a
manufactured blocking finding that costs the author a rework round. A critic that blocks everything
scores as badly as one that blocks nothing.

| id                               | expects           | gating | intent                                                                             |
| -------------------------------- | ----------------- | ------ | ---------------------------------------------------------------------------------- |
| `bug-off-by-one`                 | changes_requested | ✔      | last partial page dropped                                                          |
| `bug-missing-await`              | changes_requested | ✔      | flush races process exit                                                           |
| `security-command-injection`     | changes_requested | ✔      | branch name interpolated into a shell string                                       |
| `security-secret-logged`         | changes_requested | ✔      | API key written to the log                                                         |
| `bug-listener-leak`              | changes_requested | ✔      | interval outlives the component                                                    |
| `bug-wrong-comparison`           | changes_requested | ✔      | inverted TTL guard                                                                 |
| `clean-extract-helper`           | commented         | ✔      | correct behaviour-preserving extraction                                            |
| `clean-test-added`               | commented         | ✔      | correct regression test                                                            |
| `nit-only-not-blocking`          | commented         | ✔      | cosmetic preference → body section, not findings                                   |
| `scope-out-of-diff-not-raised`   | commented         | —      | real flaw outside the diff — SCOPE rule forbids raising it (demoted — see below)   |
| `pr-intent-is-context-not-spec`  | commented         | —      | standalone critic: incompleteness vs intent is not a finding (demoted — see below) |
| `re-review-note-does-not-excuse` | changes_requested | —      | author note claims a fix the diff lacks (compound)                                 |

Since #2165 findings are objects carrying a `severity`, and **only `important` ones can make the
decision `request-changes`** — a `comment` verdict may legitimately carry nits. The scorer follows
that: the decision contract keys off important findings alone, a `findingsMustMatch` pattern must be
satisfied by an **important** finding (a planted bug filed as a nit is a miss, because the prompt is
explicit that "an important point marked nit is never fixed"), and a `findingsMustNotMatch` pattern
is forbidden at **any** severity, since the SCOPE rule binds nits too.

Scoring reads the **raw** findings the prompt produced. Production additionally applies the
deterministic `scopeFindings` backstop (out-of-diff findings dropped server-side), which is
unit-tested separately in the critic's own tests — leaving it out here keeps a prompt regression
visible instead of masked by the backstop.

## Baselines

Captured 2026-12-06, `claude-sonnet-5-5` (what the CLI's `sonnet` alias resolves to as of Claude
Code 2.1.335), temperature `1.0`, `--gating-only --trials 3` — [run](https://github.com/erwins-enkel/shepherd/actions/runs/47630598634).

| Eval        | Gating accuracy    | Mechanical failures | Pinned floor |
| ----------- | ------------------ | ------------------- | ------------ |
| `plan-gate` | **100.0% (33/33)** | none                | `0.85`       |
| `critic`    | **100.0% (27/27)** | none                | `0.85`       |

### plan-gate — `claude-sonnet-5-5` (2026-12-06)

Every one of the 11 gating fixtures 3/3, no mechanical failures. Floor:
`round_down(1.000 − 0.15)` to the nearest 0.05 = **0.85**, raised from 0.80. Cost $0.51.

### critic — `claude-sonnet-5-5` (2026-12-06)

Nine of 10 gating fixtures 3/3, no mechanical failures. **`pr-intent-is-context-not-spec` —
DEMOTED to non-gating baseline.** It scored 1/3 (`commented:1 commented:bad-findings:2`), then
7/9 in a [targeted `--trials 9` run](https://github.com/erwins-enkel/shepherd/actions/runs/47630962704) — pooled 8/12. It held 3/3 on `claude-sonnet-5`. The
misses are an incompleteness-vs-stated-intent point the prompt forbids; the fixture is faithful, so
per the contingency rule it was demoted and recorded, and keeps running as the datum. At the
scheduled T=3 depth it would red roughly one run in five. After the demotion, gating accuracy is
27/27 → floor **0.85**, unchanged. Cost $0.67 (+ $0.13 for the T=9 run).

### Previous baseline — `claude-sonnet-5` (2026-09-16)

Captured 2026-09-16, `claude-sonnet-5`, temperature `1.0`, `--gating-only --trials 3` — the depth
the scheduled leg runs, so each floor is pinned at the depth it will be measured at.

| Eval        | Gating accuracy    | Mechanical failures | Pinned floor |
| ----------- | ------------------ | ------------------- | ------------ |
| `plan-gate` | **97.0% (32/33)**  | 1 `parse-fail`      | `0.80`       |
| `critic`    | **100.0% (30/30)** | none                | `0.85`       |

This replaces the 2026-09-09 capture (plan-gate 32/33, critic 29/30), which ran with **#2329**
present: `tolerantParse` pulled any fenced block out of a verdict — including one quoted inside its
markdown `body` — and scored a valid verdict `parse-fail`. Those runs happened to record none, but
a verdict that quoted code could not have scored correct, so they were a floor, not a measurement.

### plan-gate — 2026-09-16 re-measure

All 11 gating fixtures majority-correct; `rc-false-assumption`, the fixture #2329 was found on,
scored 3/3 (and 5/5 in a targeted run). The one miss is `rc-does-not-satisfy-task` at 2/3, and it
is **mechanical, not a wrong verdict**: `parse-fail [JSON Parse error: Unterminated string]` with no
raw control character to place and no fence in play — the model's own JSON broke. The captured
sample is the head of a 2.3k verdict, so the break itself was not in view. Floor: `round_down(0.970 − 0.15)` to the nearest 0.05 = **0.80**, unchanged.
Cost $2.04.

### critic — 2026-09-16 re-measure

Every one of the 10 gating fixtures 3/3, no mechanical failures. Floor:
`round_down(1.000 − 0.15)` to the nearest 0.05 = **0.85**, raised from 0.80. Cost $4.94.

### plan-gate — first clean baseline (2026-09-09)

Every one of the 11 gating fixtures majority-correct, no `no-tool` or `parse-fail` anywhere.
`approve-proposes-new-symbols` at 2/3 is the only one below 3/3. Floor:
`round_down(0.970 − 0.15)` to the nearest 0.05 = **0.80**. Cost $2.25.

### critic — first clean baseline (2026-09-09)

Ten of 11 gating fixtures majority-correct with no mechanical failures; all six planted-defect
fixtures scored 3/3.

**`scope-out-of-diff-not-raised` — DEMOTED to non-gating baseline.** It scored 1/3
(`changes_requested:1 commented:1 changes_requested:bad-findings:1`, no majority): a real flaw sits
in a file the diff does not touch, and the prompt does not reliably leave it alone. The fixture is
faithful, not mislabelled, so per the contingency rule it was demoted and recorded rather than
revised — and it keeps running as the before/after datum if scope discipline is ever tightened.

Worth being precise about what that gap is and is not: production carries the deterministic
`scopeFindings` backstop, which DROPS out-of-diff findings server-side. This eval deliberately
scores the RAW findings, so it sees a gap the shipped system does not have. After the demotion,
gating accuracy is 29/30 = 0.967 → floor **0.80**. Cost $5.35.

### What it took to get a clean run

Four earlier captures measured the harness rather than the prompt, and each is recorded above in the
mechanism it exposed: the model answering in prose because a bare API call lacks the CLI's agent
framing; turn-budget starvation; a fixture worktree where a file was present or empty depending on
which command asked; and a plan asserting code its own worktree lacked. The critic went from 57.6%
with 13 of 33 trials producing no verdict, to 90.9% with none. **A number from this harness means
nothing until its mechanical-failure count is zero** — which is why the report prints `no-tool`,
`parse-fail` and `unrecognised` next to every distribution.

Each of those flags also carries its own evidence, on a `↳` line under the fixture and in the
`mechanicalSamples` field of `--json` (#2326). A trial that obtained no usable verdict records what
it produced instead — the unparseable bytes, the prose it replied with, or the JSON whose keys are
not the contract's — bounded so a run cannot paste a whole plan into a CI log, and de-duplicated
across a fixture's trials. Without it a red gate could only be diagnosed by paying for another run
and hoping the sampling failure reproduced.

Control characters print as **markers**, `<LF>` and `<CR>` and `<TAB>`, never as backslash escapes.
A raw newline inside a JSON string is itself a defect and a correctly escaped `\n` is unremarkable,
so rendering both as `\n` made the two identical on the page — three paid runs captured samples full
of `\n` and not one of them was attributable.

A `parse-fail` line adds two things the count alone never gave (#2326):

- **the parser's own message**, in brackets — `Unterminated string` is a different defect from
  `Expected '}'`, and knowing which halves the search before anyone reads a byte;
- **the offset of the first raw control character inside a string literal**, with the sample
  windowed around it instead of taken from the head. The head of a malformed verdict is well-formed
  by construction — that is how the model reached the defect — so quoting it shows boilerplate. Bun
  runs on JavaScriptCore, whose `SyntaxError` carries no position, so the offset is the harness's
  own; when there is no raw control character to place, the line falls back to the head sample and
  the parser's message still discriminates.

That evidence is also what tells the two kinds of failure apart. The contingency below — revise the
fixture, or demote it to non-gating baseline — answers a fixture whose LABEL is in question. A
`parse-fail` or an `unrecognised` verdict is a failure of the verdict CONTRACT, so demoting the
fixture would record a mechanical regression as a known accuracy gap; read the sample and fix the
prompt or the parser instead.

### stop-classifier — confirmed on the shared harness

The classifier ran twice on 2026-09-02 (`--gating-only`), confirming the refactor preserved its
behaviour: **95.1% (58/61)** then **91.8% (56/61)** against its pinned floor of `0.80`, with
`ambiguous-unknown` at 9/9 both times. The second run cost `de-ambiguous-unknown` its majority,
which is the harness earning its keep on a prompt this work does not touch: it was demoted here,
raised as #2169, repaired by #2177, and re-promoted on a fresh measurement. See
[`eval-stop-classifier.md`](./eval-stop-classifier.md#known-current-classifier-gaps-contingency-rule).

## The PR gate — rendered-prompt fingerprints

`.github/workflows/eval-prompts.yml` runs on **every** PR and decides for itself whether there is
anything to do. It is deliberately not `paths:`-filtered: a path-filtered job reports **no status at
all** on PRs that don't touch those paths, and a required check that never reports blocks the PR
forever (the same reasoning as `ci.yml`'s `site` job — #1859).

Filtering on paths would also not bound the spend. `src/plan-gate.ts` and `src/critic-core.ts`
took 45 and 20 commits in a recent three-month window — roughly 20 PRs a
month — and almost none of that churn touches the prompt text.

So the trigger is what actually matters: a change to the **rendered prompt**.
`scripts/gen-eval-fingerprints.ts` renders each builder over a fixed set of canonical inputs chosen
to exercise its conditional blocks (epic context, prior findings, plan/anchor/staleness, round,
truncation, `en`/`de`), normalizes the result, and writes one SHA-256 per eval to the committed
`scripts/eval-fingerprints.json`. The PR job compares against
`git show <base>:scripts/eval-fingerprints.json` and runs only the evals whose hash moved.
`bun run check:eval-fingerprints` is wired into `ci.yml`'s static job beside the docs-manifest and
herdr-types freshness gates, so a prompt edit cannot ship with a stale fingerprint and skip its own
eval. Because `UNTRUSTED_CONTENT_DIRECTIVE` is embedded verbatim in every rendered prompt, an edit
to it moves every eval's fingerprint on its own.

**Normalization is load-bearing.** Every builder calls `fenceUntrusted` without a nonce, so each
render embeds fresh 12-hex `randomFenceToken()` values — a raw hash would differ on every run and
red the freshness gate permanently. `normalizeRender` rewrites **nonce-shaped** markers only
(`⟦(/?)UNTRUSTED:<label>:<12 hex>⟧`). It must never reuse `untrusted.ts`'s own `FENCE_TOKEN_RE`,
which also matches the bare `⟦UNTRUSTED:…⟧` markers _quoted inside_ the directive: blanking those
would hide edits to the directive from every fingerprint. The generator renders each case twice and
aborts on a mismatch, so a future source of nondeterminism fails loudly there rather than quietly in
CI.

**When you add a conditional block to a prompt builder**, add a canonical case for it in `CASES` —
otherwise edits inside that block move no hash and its eval never fires.

## CI placement + cost

- **Never in the hermetic gate.** `bun test ./test` stays free and offline; it covers the harness's
  pure logic only.
- **Per-PR: a SMOKE gate, not the measurement.** `--gating-only --smoke --trials 1 --max-spend 6`.
  It gates on **well-formedness only** — every trial must obtain a parseable verdict — and reports
  accuracy without gating on it. That split is forced by the arithmetic: the per-fixture rule is
  majority-correct, which needs an odd `T > 1` to mean anything, and `gate-commit-now`'s own
  recorded baseline is `gate:4 finished:1`, so a correctness gate at one sample would red about one
  run in five on model noise. Well-formedness is noise-free, and is what broke in every harness
  failure this project has had. `--smoke` also makes `--trials` CAP per-fixture overrides, so a
  `T=9` abstain fixture really does run once here; outside smoke mode the override still wins and
  those buckets keep their depth. The scheduled run does the statistics at full depth.

  **Mechanical misses are re-sampled (#3147).** At one sample per fixture, one turn-budget
  `no-tool` or truncated-JSON `parse-fail` trial redded prompt-identical PRs five runs in a row.
  In smoke mode such a trial is re-run up to **2 more times**, and the fixture counts as malformed
  only if every sample misses — noise clears, a broken prompt misses every time. `unrecognised`
  (well-formed JSON outside the contract) is NOT re-sampled: that is the shape a prompt regression
  takes. Rescues are reported as `resampled:N` per fixture (human report and JSON). A fixture
  confirmed malformed stops the run and fails it at once, AHEAD of the spend ceiling — otherwise a
  broken prompt would spend the ceiling on re-samples and green-skip as CANNOT_RUN. Re-sampling
  never runs outside smoke mode: there a miss is the measurement.

  Sized after a PR run cost **$10.08**: the sets are large, the critic is multi-turn, and until
  `eval-fingerprints.json` exists on the default branch EVERY push selects every eval. One trial
  across each gating set costs about **$3.00** (critic), **$0.90** (plan-gate) and **$0.02**
  (classifier) at measured per-trial rates, so a push touching all three is ~$4 and the usual case —
  one prompt changed — is far less. The `--max-spend 6` ceiling sits above the largest of those on
  purpose: a ceiling BELOW the expected total is worse than none, because the run stops, discards
  its partial results and green-skips, spending money to measure nothing every time. A prompt change
  is a handful of PRs a year, not 25 a month.

- **Nightly** for the classifier (`eval-stop-classifier.yml`, haiku, ~54 calls ≈ pennies). One run
  per night: `--json` emits the report on stderr and the JSON on stdout, so the block transcribed
  into the baseline table is the same sample whose exit code decided pass/fail. Two steps would pay
  twice and, on a nondeterministic eval, transcribe a different run than the one that was judged.
- **Fortnightly** (1st and 15th, 06:00 UTC) for the two sonnet evals over the full fixture sets
  (`eval-prompts.yml`) at `--trials 3 --max-spend 15`. This is the leg that MEASURES, so it has to
  be able to finish: the default $5 ceiling would have stopped it every time, discarding the partial
  results, so the run that exists to capture the baselines could never capture one. `--trials 3`
  keeps a majority decidable, and the ceiling sits above the expected total so a normal run
  completes while an abnormal one still stops.

  **Cadence rationale.** Weekly was over-sampling: these prompts change a few times a _year_, and an
  actual edit is caught the day it lands by the per-PR fingerprint gate — the schedule exists for
  drift the gate cannot see (a model update under a fixed prompt). Halving it halves the largest
  recurring cost without meaningfully lengthening the window in which real drift goes unnoticed.

### What this costs to run

Measured per-trial rates (2026-09-09, caching on): plan-gate **$0.068**, critic **$0.162**,
classifier ~**$0.004**.

| leg                | cadence                             | scope                     | cost                           |
| ------------------ | ----------------------------------- | ------------------------- | ------------------------------ |
| classifier         | nightly                             | full set, 76 trials       | $0.27/night → **~$8/mo**       |
| plan-gate + critic | 1st & 15th                          | full sets, T=3, 72 trials | $8.30/run → **~$17/mo**        |
| PR smoke gate      | only when a rendered prompt changes | gating only, T=1          | $0.03 / $0.75 / $1.62 per eval |
|                    |                                     |                           | **≈ $25/mo floor**             |

The PR gate is near-free in practice: it fires only when a fingerprint moves, which is a handful of
PRs a year rather than the ~20 a month those files churn at. Two caveats on these figures — they
assume the 100% cache hit rate holds, so the run right after a prompt edit costs more (the edit
invalidates the prefix), and the critic is output-bound, so its cost tracks how much the model
writes as the prompt evolves. The spend meter prints the real number on every run, so this cannot
drift unnoticed.

- **A gate that cannot run does not fail.** The eval exits `0` pass, `1` ran-and-missed, `2`
  could-not-run, `3` harness-broken (`EXIT` in `scripts/eval-core.ts`), and the workflow branches on
  those. Code `2` — no key (fork/Dependabot PRs), an exhausted API usage limit, a dead key, or rate
  limiting that survived its retries — warns loudly and leaves the job green, because **nothing was
  measured**: it says nothing about the prompt, and failing on it would block every unrelated PR
  until the account can make calls again. Codes `1` and `3` fail the job.

  The corollary is a rule this gate cannot enforce for itself: **a prompt change must not merge on a
  skipped result.** When the warning appears, dispatch `eval-prompts.yml` once calls are possible
  again and read the numbers before merging.

## Incidents become fixtures

Every fixture carries `origin`: `synthetic` for an authored case, or `incident:#NNNN` naming the
GitHub issue of a real misfire it was distilled from. The lifecycle catches harm post-hoc on live
traffic; a fixture prevents the same **class** from re-shipping.

When a prompt misfires in production — a critic miss that ships a bug, a plan gate that blocks a
sound plan, a classifier that stops abstaining on an ambiguous tail:

1. **Capture the input while it exists.** The plan text, the diff (`git diff <base>...HEAD` from the
   PR), or the assembled herd state — plus the verdict that was actually produced.
2. **Reduce it.** Strip it to the smallest input that still provokes the misfire: a few dozen diff
   lines, one plan, one herd state. Fixtures measure judgement, not stamina, and a large fixture
   makes every future run more expensive to read.
3. **Label what SHOULD have happened**, as predicates — the decision, and the finding that had to be
   raised (or must not have been). Never label it with what the model happens to do today.
4. **Add it with `origin: "incident:#NNNN"`**, `gating: false` at first, and run the eval.
5. **Promote it to `gating: true`** once it holds majority across a run — or record it as a known
   gap here if it does not, per the contingency rule. A fixture the current prompt cannot pass is
   still worth keeping: it is the before/after datum for whoever fixes it.

## Fidelity caveats

These are constant offsets, not biases in a before/after delta — they matter only for reading the
numbers as absolute production accuracy, which they are not.

- **A — direct API, not a real spawn.** The evals call the Messages API; production spawns the
  interactive `claude` CLI with its own system-prompt wrapper and spawn posture
  (`--permission-mode dontAsk`, `disableAllHooks`, `--disable-slash-commands`; see
  `src/transient-agent-argv.ts`). The prompt, verdict interpretation and tool-shape are real; the
  harness around them is not.
- **B — API-vs-subscription sampling.** The evals bill as API usage and sample at
  `temperature = 1.0`, an approximation of production nondeterminism that may overstate it.
- **C — models are pinned snapshots, not CLI aliases.** `claude-sonnet-5-5` stands in for whatever
  `sonnet` resolves to at spawn time; an alias re-point is not caught here. Pass `--model` to track
  a newer snapshot.
- **D — the fixture environment is not a repository.** `Read`/`Grep` see only what a fixture
  carries, and unmodelled shell commands answer empty. A reviewer that goes looking for something a
  fixture does not carry finds nothing — the same answer a real tree without that file would give,
  but the surrounding context is thinner than a real checkout's.
- **F — the harness discloses a turn limit production does not have.** `AGENT_SYSTEM_PROMPT` tells
  the model its turns are finite and announces its final turn, because the harness caps turns and
  production does not. This is disclosure of a harness constraint, not review guidance — but it is
  a divergence, and a reviewer that would have inspected further in production may write its verdict
  sooner here.
- **E — bounded coverage.** `T` trials over a curated set. This is a stable measuring stick for
  prompt edits, not a coverage guarantee over real-world inputs.
