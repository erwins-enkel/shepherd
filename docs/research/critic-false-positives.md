# Research: how often is the PR critic wrong?

Issue #4588. Before building a verifier pass that re-checks critic findings before they reach the
task agent, this report measures how often the critic's **blocking** findings are false positives,
using existing data only. It works from a read-only copy of the live DB and from GitHub PR comments
and reviews. It makes no product change.

**Verdict: the critic's false-positive rate is low. It does not cross the verifier threshold.** In
a random sample of 120 blocking findings, 3 were false positives: **2.5% [0.9, 7.2]**. All three
were scope objections to changes the operator had approved in-session, where the critic could not
see the approval. None in the sample was a misreading of code: **0/119 [0.0, 3.1]**. Code-level
errors do exist, but they are rare: about 5 of the 14 sound agent declines in def. 1, roughly 0.3%
of findings. The pre-registered threshold for building a verifier is a 95% lower bound of at least
10%. The measured upper bound is 7.2%. A verifier would catch the rare code-level errors, but not
the more common missing-context failures; see [Recommendation](#recommendation).

## Window and population

Snapshot taken 2026-12-19. All metrics use one window: **2026-10-20 13:34 UTC to 2026-12-19
19:16 UTC (60 days)**. The start is the retention edge of `signals`, which holds the verdict
bodies and the finding lists sent to agents.

| Item                                                                  |    Count |
| --------------------------------------------------------------------- | -------: |
| Critic runs (`reviewer_spawns`, `kind = 'review'`)                    |     4870 |
| … `clean`                                                             |     3360 |
| … `changes_requested`                                                 |     1137 |
| … `error`                                                             |       23 |
| … no recorded outcome (e.g. discarded, superseded or still in flight) |      350 |
| Repos with a `changes_requested` review                               |       27 |
| PRs with at least one `changes_requested` review                      |      902 |
| … merged / closed unmerged                                            |  900 / 2 |
| Steers carrying blocking findings to the agent                        |     1130 |
| **Blocking findings** (numbered items in those steers)                | **1430** |
| Author notes (agent replies to findings, see def. 1)                  |      114 |

The unit is a **blocking finding**: one numbered item in the steer "The PR critic reviewed your
latest push. These are the BLOCKING points" (`verdict.findings`). Nits are left out because they
never trigger a rework round. Findings the server already drops before the steer (out-of-diff
findings, verdicts on a head that moved) are excluded by construction. All 1137
`changes_requested` reviews except 7 have a steer. That gives 1.27 blocking findings per steer.

### Data sources and what was not usable

- `reviewer_spawns` (append-only) gives the run count and the outcome of each run.
  `delivery_facts` maps the session to repo and PR number for 97% of runs.
- `signals` rows with `kind = 'reply'` hold the steer text, and so the findings. Rows with
  `kind = 'critic'` hold the verdict body.
- From GitHub (read-only GraphQL, all 902 PRs) come PR state, commits, and every comment or review
  that carries `<!-- shepherd-critic -->` or `<!-- shepherd-author-note -->`.
- **`reviews` was not used.** Archive deletes it; only 1 row is left.
- **`review_feedback` is empty (0 rows).** The disagreement signal comes from author notes on
  GitHub instead. The address steer tells agents to post one with the
  `<!-- shepherd-author-note -->` marker when they decline a finding.
- **Operator dismissals can't be measured directly.** The `dismissed` flag lives only in
  `reviews`, and no log line records a dismissal. Definition 3 uses a proxy.

## False-positive definitions and rates

95% Wilson intervals. Rates are per blocking finding (n = 1430) unless stated otherwise.

| #   | Definition                                               | k / n                    | Rate [95% CI]       |
| --- | -------------------------------------------------------- | ------------------------ | ------------------- |
| 1   | Agent declined, decline stood, merged without change     | 22 / 1430                | 1.5% [1.0, 2.3]     |
| 1s  | … and the decline was sound on the code                  | 14 / 1430                | 1.0% [0.6, 1.6]     |
| 2   | Re-reported after it was already fixed                   | 0 / 1430                 | 0.0% [0.0, 0.3]     |
| 2b  | Repeated over a justification posted just before the run | 2 / 1430                 | 0.1% [0.0, 0.5]     |
| 3   | Operator merged over the critic's last objection (proxy) | 44 / 1430 (37 / 900 PRs) | 3.1% [2.3, 4.1]     |
| 4   | **Adjudicated sample (headline)**                        | **3 / 119**              | **2.5% [0.9, 7.2]** |
| 4c  | … sample, code-level errors only                         | 0 / 119                  | 0.0% [0.0, 3.1]     |

Union of the signal-based definitions 1, 2b and 3 (upper bound, counting overlaps twice): 68 / 1430 =
4.8% [3.8, 6.0].

### 1. Declined and upheld

An author note declined a finding, no later critic review on the PR raised it again, and the PR
merged without the requested change. All 114 author notes were adjudicated, not a sample.

- 84 notes decline nothing. They report fixes, agree but defer, explain a temporary commit, or are
  about CI.
- 30 notes decline a total of 32 findings. 22 of those declines stood (69% of declines); in 10 the
  critic raised the point again or the agent made the change after all.
- Of the 22 that stood, 14 were sound on the code: the agent was right and the critic was wrong.
  One was a valid finding settled by operator acceptance. For 7, the agent cited operator sign-off
  that can't be checked from the PR.

Example (public): [shepherd#4209](https://github.com/erwins-enkel/shepherd/pull/4209#issuecomment-7185101330).
The critic asked that a `localhost` HUD map previews to `127.0.0.1`. The agent kept the mapping,
citing the operator's sign-off on the same-site trade-off. The PR merged with the mapping
unchanged. This one counts toward the 7 unverifiable cases, not the 14 sound ones.

The sound declines, all in private repos, split into two groups:

- **Code-level errors, about 5 of the 14** (about 0.3% of all findings). The critic assumed an
  API response shape that the real tool doesn't return. It misjudged a framework's path
  resolution, which the agent disproved with a test. It asked to drop a config entry or flag that
  the tooling actually needs.
- **Missing context, the rest.** The critic judged the PR against an older task than the one it
  closed. It demanded removing a section that the repo's bootstrap directive requires verbatim. It
  asked for a rebase onto a branch that had already been closed. It didn't see an operator
  approval that was on record.

The split between the two groups is my reading of the adjudication notes; it is approximate.

### 2. Re-reported after fix (the #2175 stale-head pattern)

Candidates: on the same PR, a finding in review N+1 that names the same file as a finding in review
N and shares at least 25% of its identifier tokens (Jaccard similarity). That gave 50 candidates
on 36 PRs, all adjudicated against the head the later review saw:

- 32 were legitimate repeats: the problem was still present.
- 16 were different issues, usually a new defect introduced by the fix.
- 2 were false positives of a different kind (row 2b), 4.0% [1.1, 13.5] of candidates.

Neither of the two is the stale-head code pattern of #2175, so def. 2 itself is 0. In both, the critic ignored a
justification posted seconds before its run: an author note recording the owner's decision in one
case, and a PR-body edit adding a "departure from the plan" section in the other. **The classic
pattern, a finding re-raised on code already fixed, did not occur: 0 / 50 [0.0, 7.1].** That fits
the server's existing guard, which discards a verdict whose head moved during the run and logs
`[review] verdict discarded … head moved`. The candidate match is deliberately loose, so a
paraphrased repeat that names a different file could be missed.

### 3. Operator override (proxy for dismissal)

37 of the 900 merged PRs with a `changes_requested` review merged while the critic's last verdict
before the merge was still `changes_requested`: 4.1% [3.0, 5.6] of PRs. The last steer on those
PRs carried 44 findings. **This is an upper bound, not an FP rate.** Reading the three public cases
shows real findings that the operator accepted as known risk or follow-up:

- [shepherd#3247](https://github.com/erwins-enkel/shepherd/pull/3247#issuecomment-6352018738)
  found that cross-repo routing skips the token's repo-scope check, and that routed spawns escape
  the drain cap.
- [shepherd#3288](https://github.com/erwins-enkel/shepherd/pull/3288#issuecomment-6369748350)
  found that focus was lost after selecting from the overview, which was partly fixed.
- [shepherd#4209](https://github.com/erwins-enkel/shepherd/pull/4209#issuecomment-7185096160) is
  the `localhost` preview mapping from def. 1.

These findings were not adjudicated beyond reading them. They are not evidence of critic error.

### 4. Adjudicated sample (headline)

A seeded random sample (`random.seed(4588)`) of 120 of the 1430 findings. Each was labelled TP, FP
or unclear by checking the finding's premise against the code at the reviewed head. If the
reviewed head had been force-pushed away, the base code and the later fix were used instead. A
later "fix" commit did not count as proof of a TP, because agents also comply with wrong findings.
Labels came from six parallel adjudicators with a fixed rubric and no target rate. 12 labels (10%)
were then re-checked by hand: 9 TPs against the git objects and all 3 FPs against their author
notes. All 12 held.

Result: **116 TP, 3 FP, 1 unclear.** FP rate excluding unclear is 3/119 = 2.5% [0.9, 7.2].
Counting unclear as FP, it is 4/120 = 3.3% [1.3, 8.3].

All three FPs, and the one unclear item, have the same shape. The critic flagged scope that went
beyond the plan: an unrelated seed script, a survey kept out of the repo, and a changed backlog
read that the plan had not approved. In each case the operator had approved it in the live session,
and the critic had no record of that. As a TP example of what the critic catches, see
[shepherd#4607](https://github.com/erwins-enkel/shepherd/pull/4607#pullrequestreview-6425623385):
the bake-in missed the `delta === null` branch of `epicDeltaLines`, which still carried the old
ALL-CAPS wording. That was confirmed at `9d97a809`.

## Verifier threshold

**Threshold, fixed before measuring:** build a verifier pass if the headline adjudicated FP rate
has a **95% lower bound of at least 10%**. If the point estimate is 10% or more but the lower bound
is under 10%, the result is inconclusive and should be measured again.

Token break-even, from `reviewer_spawns.totalTokens` medians in the window:

- A `changes_requested` critic run costs a median of 1.26M tokens; a clean run costs 0.84M. Most
  of that is cache reads.
- A false positive wastes one agent address round plus one re-review, roughly 1.7M tokens. The
  re-review costs about 0.84M, and the address round is assumed to cost about the same.
- A verifier scoped to the cited code is assumed to cost about 0.4M per `changes_requested`
  review, about a third of a critic run.

At 1.27 findings per review and an assumed 80% verifier recall, a verifier pays for itself at an
FP rate of about 0.4 / (1.27 × 1.7 × 0.8) ≈ **23%**. A wrong finding also has costs beyond tokens:
compliance can introduce wrong changes, and an extra round adds latency. Those lower the
break-even. A verifier that wrongly drops true findings raises it. The 10% threshold is
deliberately generous to building one.

**Result: it does not cross.** The headline is 2.5% with an upper bound of 7.2%, under the
threshold. Counting unclear as FP, the upper bound is 8.3%, still under. Even the loosest union of
signals, 4.8%, is below it.

## Recommendation

- **Don't build a general verifier pass.** The critic's code-level claims held up in every case of
  the def. 4 sample. Def. 1 does show code-level errors, about 5 of its 14 sound declines (an
  assumed API response shape, a framework behaviour the agent disproved with a test), but at
  roughly 0.3% of findings a verifier would mostly re-confirm correct findings.
- **Most false positives come from missing context, not from misread code.** All sample FPs and
  the larger part of the def. 1 declines are of this kind. The critic flags scope departures without seeing the operator's in-session approval, or an author
  note or PR-body edit that lands seconds before its run. A cheaper fix is to give the critic
  durable access to those approvals: plan revisions and amendments, author notes up to spawn time,
  and the current PR body. A second model reading the same code would not see them either, so a verifier would not catch
  this kind. This
  would be a separate issue; this PR doesn't build it.
- **Persist operator dismissals** in an append-only form (today only the deletable `reviews` row
  holds them), so the next measurement can use the dismissal signal directly.
- **Re-measure** if the critic's model, prompt or diff scope changes materially, using the same
  definitions and a fresh seed.

## Limitations

- **Adjudication is judgment.** Adjudicators were LLM agents with a fixed rubric, and 10% of their
  labels were spot-checked by hand. Where the reviewed head was unknown or rebased away, about 30% of
  the sample, the premise was judged from the base code and the later fix.
- **Population.** Only steered blocking findings are counted. Reviews of PRs that later closed
  unmerged are almost absent: 2 of 902.
- **Privacy.** Most repos are private. Examples and links come from public repos only; private
  repos appear only in the counts.
- **Window.** 60 days, bounded by `signals` retention. Earlier critic runs (from 2026-09-20 in
  `reviewer_spawns`) have no finding text in the DB.

## Appendix: method

Run from a scratchpad, not committed. The DB was copied with
`sqlite3 'file:~/.shepherd/shepherd.db?mode=ro' '.backup <copy>'`.

```sql
-- runs by outcome in the window
SELECT outcome, count(*) FROM reviewer_spawns
WHERE kind = 'review' AND spawnedAt >= 1792503263418 GROUP BY 1;
-- steers carrying blocking findings (split on /^\d+\. / up to the "Nits" / "Fix what's valid" tail)
SELECT sessionId, repoPath, ts, headSha, payload FROM signals
WHERE kind = 'reply' AND payload LIKE 'The PR critic reviewed%' AND ts >= 1792503263418;
-- session -> PR
SELECT sessionId, repoPath, prNumber FROM delivery_facts;
```

GitHub data was fetched in GraphQL batches of 15 PRs. For each PR the query read `state`,
`mergedAt`, the last 100 `comments` and 60 `reviews` (filtered client-side to the two markers),
and the last 100 `commits`.

- **Def. 3** takes, for each PR, the latest `clean` or `changes_requested` run completed before
  `mergedAt`.
- **Def. 2** compares consecutive steers on a PR: same leading file path and identifier-token
  Jaccard of at least 0.25.
- **Def. 4** draws `random.sample(findings, 120)` with `random.seed(4588)`. It samples from the
  findings that map to a fetched PR.
