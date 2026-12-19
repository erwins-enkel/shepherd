---
title: Review policy (REVIEW.md)
description: How a repository steers Shepherd's PR critic with a version-controlled REVIEW.md, and why the file is read from the base commit rather than the pull request.
---

Shepherd's PR critic runs a fixed set of built-in review lenses. A repository can **add** to them
with a version-controlled policy file.

It is not a setting. There is nothing to switch on: commit the file, and the next review reads it.

## `REVIEW.md`

Put the policy at **`REVIEW.md`** in the repository root, or at **`.shepherd/review.md`** if you
would rather not spend a root-level file. If both exist, `REVIEW.md` wins.

It is ordinary Markdown — extra passes you want run, areas you do not want reviewed, severity
guidance specific to this codebase:

```markdown
# Review policy

## Extra passes

- **Migrations.** Any change under `db/migrations/` gets a rollback pass: does the down-migration
  actually reverse the up-migration, and is it safe to run against a populated table?
- **Public API.** A change to `src/api/**` is a compatibility surface — call out anything a
  published client would notice.

## Known exclusions

- `src/generated/**` is code-generated. Do not review its style or structure; review the generator.
- We test the CLI by hand. A missing test for `bin/**` is not a finding here.
```

Both critics read it: the session critic that reviews a Shepherd task's own PR, and the standalone
critic that reviews every open PR in a repository with **Review all PRs** on. The policy belongs to
the *repository*, not to who opened the pull request.

The plan reviewer reads it too. When the plan gate reviews a task's plan before any code is written,
the policy rides along, read from the commit the plan reviewer's copy of the code is based on (the
task branch's merge-base with its base branch). Shepherd first checks that this commit is really on
the base branch as fetched from the remote; if it cannot confirm that, for example offline, the plan
reviewer runs without the policy. The plan reviewer applies it to the plan: an
approach that would ship a defect the policy calls blocking is a finding. Rules that only make sense
for a diff, such as citing changed lines or the nit cap, do not apply to a plan.

## It is read from the base commit

The critic reads the policy from the **base commit of the pull request** — the merge target — not
from the branch it is reviewing.

That is deliberate, and it is the reason the policy can steer a review at all. Everything the critic
reads out of a pull request (the diff, the description, the plan, review comments) is fenced as
untrusted data that it is instructed never to obey; otherwise a pull request could talk its way past
its own review. `REVIEW.md` is the exception: it is handed over as genuine instruction. What makes
that safe is that the text can only come from work the repository has **already reviewed and
merged** — a branch cannot rewrite the rules it is about to be judged by, which matters most for a
pull request from a fork.

The consequence to know about: **the pull request that adds or edits `REVIEW.md` is not reviewed
under it.** The new policy takes effect once it lands on the base branch.

## The built-in lenses stay the floor

The policy may only add. Shepherd's own contract — the scope rules, the verification discipline,
findings routing, and the verdict format — is not negotiable by a file in the repository.

Concretely:

- The policy **may** add review passes, add emphasis, and state repo-specific severity guidance.
- It **may** declare known exclusions that narrow which areas or which classes of issue the critic
  spends attention on.
- An exclusion **may never** suppress a correctness or security defect the critic actually verified
  in the diff.
- Anything raised under the policy is routed like any other point: it becomes a finding, carrying
  the severity and pass the critic declares for it. The policy adds passes, not a new kind of
  output.

The file is capped at about 8 KB. A longer one is truncated with a visible marker rather than
silently cut — but a review policy that runs past a page is probably documentation in the wrong
place.

## Severity: Important and Nit

Every point the critic raises is declared with a **severity** and a **pass**.

- **Important** is work the author must do: a correctness bug, a security issue, a broken contract,
  a missing catalog counterpart, or a change that does not do what the task asked. Only important
  findings are sent back to the agent, count toward the rework budget, and hold up the merge train.
  A verdict that raises nothing important is a comment, never a request for changes.
- **Nit** is everything non-blocking — a naming preference, a stylistic choice, a refactor you would
  like but the task did not require. Nits are recorded and posted in the review's
  `Nits (non-blocking):` section, and they are never sent back as work. At most five survive per
  review; the rest are discarded, so the critic is asked to pick the five worth reading.

The **pass** names where the point came from — `bug`, `security`, `compliance` (a repo policy, house
rule, or catalog requirement) or `scope`. When `security` fits at all, it wins. Apart from the
late-round rule below, it is classification only.

Each point also declares its **origin** relative to the previous review round: `prior` (an earlier
finding that is still not addressed), `regression` (caused by what changed since the previous
review, including breakage in code that did not change) or `new` (anything the previous review could
already have raised).

A repository's policy can state which classes of issue matter more here, but it cannot change what
the two severities mean, and an exclusion still may never suppress a verified correctness or
security defect.

## Late rework rounds

Past the halfway point of the rework budget, a `new` point no longer blocks. Shepherd records it as a
nit, tagged `late round` in the posted review, and does not send it back to the agent. A review left
with nothing blocking is a comment, so the task can move on. Security points, unaddressed prior
findings and regressions still block at any round.

The plan gate applies the same rule. A demoted plan finding appears under the reviewer's suggestions,
and a plan left with nothing blocking is approved.

The rule only applies when Shepherd has a reliable baseline to compare against: the previous review
requested changes, and its revision is available to the reviewer. After a technical failure, a
force-push that removed the previous head, or a previous plan review that saw a truncated plan,
the round runs without it.
