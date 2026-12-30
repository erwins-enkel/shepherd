# Entire as a GitHub alternative (2026-12-30)

**Question:** should Shepherd support [Entire](https://entire.com/) as a git host next to GitHub, Gitea/Forgejo and local mode?

**Verdict: yes, as an experimental opt-in adapter. Not as a GitHub replacement, and not for our own repo.** Pull requests, reviews, merging and issues all worked against the live API. CI is untested, and Entire has no labels or dependencies of its own, so Shepherd would have to store them itself.

Method: Entire's docs, terms, status feed and CLI source, Shepherd's forge code, and a hands-on test on a private throwaway repo in the EU region (since deleted). The first version of this report was written without an account and said "not now". [What changed](#what-the-test-corrected) is listed below.

## What Entire is

- A hosted git forge led by former GitHub CEO Thomas Dohmke. The full forge [launched on 2026-10-26](https://entire.com/blog/the-git-forge-for-agent-human-collaboration), about two months ago.
- **Hosting:** repos live on Entire (`/et/project/repo`) or mirror a GitHub repo (`/gh/owner/repo`). Seven jurisdictions, including the EU.
- **Trails** replace pull requests. A trail holds the intent; each linked branch is a **change** with its own diff, reviews, gates and merge. A trail without a change works like an issue.
- **Sessions:** the MIT-licensed CLI records agent transcripts and stores them as git refs in the repo.
- **Price:** hosting, trails and session storage are [free](https://entire.com/pricing). Entire's own review agents cost prepaid credit. SSO, SOC 2 and on-premises are Enterprise.
- **Speed:** "up to 89x faster pushes than GitHub" comes from Entire's own benchmark, [forgemark](https://github.com/entireio/forgemark). I found no independent confirmation.

## Test results

Everything ran as a service account unless noted, so Shepherd would not have to act as a person.

| Shepherd needs                          | Result on Entire                                                                                                                             |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Open a PR                               | Works through the trail route. The simpler `/repos/{id}/changes` route returns 500 for service accounts; the same request works for a person |
| List, close, reopen, retarget, comment  | Works                                                                                                                                        |
| Head SHA, conflicts, behind count       | Works, one detail call per change                                                                                                            |
| Merge pinned to a head SHA              | Works. A stale SHA gets 409, a conflict gets 409                                                                                             |
| Merge style                             | Merge commit, or fast-forward when possible. No choice in the merge call                                                                     |
| Squash                                  | Only through a lower-level git merge call. The change stays open and can only be closed, never marked merged                                 |
| Critic verdict                          | Works as a **finding** (see below)                                                                                                           |
| Create the epic branch (`ensureBranch`) | Works. 409 if it already exists                                                                                                              |
| Issues                                  | Works: create, list, read, update, close                                                                                                     |
| Labels and blocked-by links             | Not built in, but a trail stores free-form `metadata`                                                                                        |
| Link an issue to its PR                 | Built in: a change always belongs to a trail                                                                                                 |
| Git access                              | Works with `git-remote-entire`. HTTPS with a token also authenticates                                                                        |

Calls took 13 to 235 ms. 120 reads, six at a time, ran without a rate limit. That is a light load, not a limit test.

### Post the critic verdict as a finding

- **Not as a change request.** With the approvals gate on, a change request blocks the merge and stays there. A new push didn't clear it, even with "dismiss stale approvals" on. Another person's approval didn't either. I found no dismiss call. Shepherd never approves a PR, so it could not clear its own verdict. With that gate off, the request is refused (409).
- **A finding fits.** A `high` finding on the whole change blocked the merge, stayed after a push, and cleared once the service account resolved it. That matches how Shepherd dismisses its change request after a clean re-review. It needs the repo's **findings gate** switched on.
- Shepherd only clears its verdict if the forge has `dismissCriticReviews` **and** the PR status reports `criticBlock`. The adapter needs both: set `criticBlock` while one of its own findings is open, and resolve those findings in `dismissCriticReviews`. Without them, a clean re-review would leave the change blocked.
- A clean verdict maps to a review `summary` without a finding.
- `mergeability` lagged: right after the finding it still said mergeable, while the merge call already refused. Trust the merge call.

### Issues, labels and epics

- `metadata` came back in both list and detail reads, so `labels`, `blockedBy` and a parent number can live there.
- An update replaces the whole object, so Shepherd must read, change and write it back. `If-Match` rejects a stale write (412).
- **That makes a safe claim possible, but Shepherd doesn't use it yet.** The drain treats claiming as best effort: if `addIssueLabel` fails, it logs the error and starts the session anyway (`claimAndSpawn` in `src/drain.ts`; `claimLinkedIssue` in `src/server.ts` also swallows the error). For two machines to be safe, the claim must report "already taken" and the drain must then skip the issue, not retry the write.
- These labels are only visible to Shepherd. They don't show up as labels for people on entire.com, and the API can't filter by them.
- After its change merges, a trail keeps status `open` and gets phase `complete`. The adapter must read the phase: `complete` or `closed` means the issue is done.
- **Epics have a blocker: squash.** The drain merges every epic child with a hard-coded `method: "squash"` (two places in `src/drain.ts`), whatever the forge's merge method is. Entire's merge call can't squash, and the workaround never marks the change merged. The drain has to honour the forge's merge method, or fall back when a forge can't squash, after checking what relies on squashed children.
- Landing the finished epic uses whichever forge resolves and its own merge method, so that part could work. The rebase, draft pre-open and red-CI rerun passes in `src/drain.ts` are GitHub-only.

## What is missing or untested

- **CI.** Results come from plugins (Depot, Buildkite and others, in public preview), and I did not connect one. Reading checks works but was empty. Logs, reruns and artifacts stay with the CI vendor. Shepherd's no-CI shortcut is GitHub-only (`src/checks-gate.ts`), so a repo without CI would wait forever for green checks until that is extended.
- **Security alerts.** No Dependabot or code scanning equivalent.
- **Anonymous clones.** A "public" repo is readable by [any signed-in Entire user](https://docs.entire.com/cli-reference/repo.md) only. That rules out moving our own repo.
- **Mirrors.** Trails are off by default on a GitHub mirror, so I could not check whether GitHub PRs appear there. The adapter should start with native repos only.
- **Push events.** Webhooks need a registered plugin and are experimental. Shepherd would poll.

## Risks

- **Young API.** It is version 0.1.0, we hit a 500 on a documented route, and some useful endpoints have no reference page. Expect breakage; this is why it must stay opt-in.
- **Overlap.** Entire's review agents and auto-merge do the same job as our critic and merge train. Leave them off, or two reviewers and two merge authorities act on one change.
- **Region.** On our EU account, GitHub mirrors were placed in both the EU and the US, with the US as the processing region. Check this before mirroring private code.
- **GitHub App.** It asks for write access to contents and pull requests. On 2026-10-20 a [configuration error](https://status.entire.io/) added unrequested checks and body links to PRs on some mirrored repos.
- **Transcripts.** `entire enable` pushes redacted session transcripts with the code. Entire calls redaction ["a safety net rather than a guarantee"](https://docs.entire.com/security.md). Don't run it in a public repo.
- **Availability.** The status feed lists 11 incidents since February, none rated above minor. One made repos unavailable for 13 minutes.

## Recommended adapter

An `entire` forge kind for **native repos only**, off unless configured in `forges.json`. Today an `entire://` origin resolves to no forge at all, so nothing existing changes.

1. **First slice: pull requests.** Resolve the host and region, exchange the service account secret for a token (it lasts at most 10 minutes), and implement the required `GitForge` methods plus close, comment, retarget and `ensureBranch`. Verdicts go out as findings, with `criticBlock` and `dismissCriticReviews` to clear them. `prChangedPaths` is needed too: without it, the protected-path hold (on by default) stops every auto-merge until an operator signs off that head. Merge method is `merge`.
2. **Second slice: issues.** Trails as issues, with labels, claims and dependencies in `metadata`. This turns on the backlog and drain. Sharing one repo between machines needs the claim change above, and epics need the squash change.
3. **Third slice: CI,** once someone has connected a provider.

For scale: `GitForge` has 94 methods, 9 of them required. Gitea implements 28 of them in 733 lines.

Also needed: the git, API and login hosts in the egress allowlist, `git-remote-entire` or a credential helper for agents, and a visible "experimental" label.

**Setup an operator would do:** create a project and repo, add a service account with the `writer` role, store its secret (1 year at most), and switch on the findings gate.

## What the test corrected

- "No API for branch-less trails": wrong. It is in the published API spec, only without a reference page.
- "No labels, so no drain": too strong. `metadata` can hold them. Safe claims across machines still need a drain change.
- "Post the verdict as a change request": wrong for Entire. It can't be cleared.
- "Squash is a gap": confirmed, with a workaround that loses the merged status.
- "A finding stayed after a push" (this report, corrected in #4762): it stays open, but any push marks it stale, and Entire's findings gate then passes. Shepherd has to hold the merge itself.

## Sources

- Entire docs: [comparison with GitHub](https://docs.entire.com/platforms/compare-to-github.md), [trails](https://docs.entire.com/guides/trails/overview.md), [gates](https://docs.entire.com/guides/trails/gates.md), [checks](https://docs.entire.com/guides/ci/checks.md), [API login](https://docs.entire.com/guides/api/authentication.md), [regions](https://docs.entire.com/guides/api/regions-and-routing.md), [webhooks](https://docs.entire.com/guides/api/plugins/webhooks.md), [service accounts](https://docs.entire.com/guides/configuration/service-accounts.md), [GitHub App](https://docs.entire.com/guides/repositories/github-app-access.md)
- [API spec](https://docs.entire.com/openapi/generated/trails.json), [terms](https://entire.com/terms), [CLI source](https://github.com/entireio/cli)
- Coverage: [InfoQ](https://infoq.com/news/2026/11/entire-git-forge-coding-agents), [Hacker News](https://news.ycombinator.com/item?id=50247453), [Thoughtworks](https://www.thoughtworks.com/radar/tools/entire-cli)
