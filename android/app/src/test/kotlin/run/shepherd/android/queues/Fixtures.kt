package run.shepherd.android.queues

import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.PrKind
import run.shepherd.android.api.models.UpNextCachedSnapshot
import run.shepherd.android.api.models.UpNextIssueRef
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextKind
import run.shepherd.android.api.models.UpNextPr
import run.shepherd.android.api.models.UpNextPrAction
import run.shepherd.android.api.models.UpNextPrBand
import run.shepherd.android.api.models.UpNextPrBlockReason
import run.shepherd.android.api.models.UpNextSection

fun issue(
    number: Long,
    repo: String = "/a",
    label: String = "A",
    title: String = "Task",
    age: Long = 1,
    priority: Boolean = false,
    kind: UpNextKind = UpNextKind.feature,
    labels: List<String> = emptyList(),
) =
    UpNextItem(
        repoPath = repo,
        repoSlug = null,
        repoLabel = label,
        number = number,
        title = title,
        url = "https://example.test/$number",
        kind = kind,
        priority = priority,
        createdAt = age,
        labels = labels,
        issueRef = UpNextIssueRef(number, "https://example.test/$number", title),
    )

fun section(items: List<UpNextItem>, priority: Boolean = false, repo: String = "/a") =
    UpNextSection(
        kind = if (priority) UpNextSection.Kind.priority else UpNextSection.Kind.repo,
        repoPath = repo.takeUnless { priority },
        repoSlug = null,
        repoLabel = repo.takeUnless { priority },
        items = items,
        totalCount = items.size.toLong(),
    )

fun snapshot(vararg sections: UpNextSection, failed: Long = 0, prs: List<UpNextPr>? = null) =
    UpNextCachedSnapshot(1, sections.toList(), 2, null, failed, pullRequests = prs)

fun pr(
    number: Long,
    band: UpNextPrBand = UpNextPrBand.ready,
    action: UpNextPrAction? = UpNextPrAction.merge,
    block: UpNextPrBlockReason? = null,
    checks: ChecksState = ChecksState.success,
    kind: PrKind = PrKind.regular,
    repo: String = "/r/web",
    title: String = "Task",
    age: Long = 1,
    base: String? = "main",
    approval: Boolean? = null,
    head: String? = "head",
) =
    UpNextPr(
        repoPath = repo,
        repoSlug = null,
        repoLabel = repo.substringAfterLast('/'),
        number = number,
        title = title,
        url = "https://github.test/o/${repo.substringAfterLast('/')}/pull/$number",
        author = "kai",
        kind = kind,
        createdAt = age,
        checks = checks,
        mergeable = block != UpNextPrBlockReason.conflict,
        band = band,
        action = action,
        awaitingWorkflowApproval = approval,
        baseRefName = base,
        mergeMethod = MergeMethod.squash,
        blockReason = block,
        headSha = head,
    )
