package run.shepherd.android.ui

import android.text.format.DateUtils
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.GhGrant
import run.shepherd.android.api.models.GhPermissionRequest
import run.shepherd.android.api.models.RepoAccess
import run.shepherd.android.api.models.SharedRepoGrant
import run.shepherd.android.api.models.SharedRepoRequest
import run.shepherd.android.grants.GrantRepo
import run.shepherd.android.grants.GrantSituation
import run.shepherd.android.grants.RepoAnswer
import run.shepherd.android.grants.SessionGrants
import run.shepherd.android.herd.HerdPartition

/** What the session asks the operator for, and how the last answer went. */
@Composable
fun GrantCards(grants: SessionGrants, now: GrantSituation) {
    val permission = grants.permission(now)
    val repository = grants.repository(now)
    val hold = grants.hold(now)
    val notice = grants.notice(now)
    if (permission == null && repository == null && hold == null && notice == null) return
    Column(Modifier.verticalScroll(rememberScrollState()).padding(12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (notice != null) FeedbackLine(notice, grants::clearNotice)
        permission?.let { key(it.id) { Permission(grants, now, it) } }
        repository?.let { key(it.id) { Repository(grants, now, it) } }
        hold?.let { Hold(grants, now, it) }
    }
}

@Composable
private fun Permission(grants: SessionGrants, now: GrantSituation, request: GhPermissionRequest) =
    Card(Palette.Amber) {
        LaunchedEffect(grants, now.session.repoPath) { grants.nameRepo(now.session) }
        var confirming by rememberSaveable { mutableStateOf(false) }
        val known = SessionGrants.known(request)
        val permission = if (known) request.permission.value else stringResource(R.string.android_unknown)
        val repo = grants.repo
        Title(stringResource(R.string.gh_request_banner_title, permission))
        when (repo) {
            GrantRepo.Loading -> StatusLine(stringResource(R.string.settings_loading), Palette.Muted)
            is GrantRepo.Named -> Applies(R.string.android_grant_repo, repo.slug)
            is GrantRepo.Checkout -> Applies(R.string.android_grant_checkout, repo.path)
        }
        Line(request.reason)
        for (file in request.files.take(FILES)) Line(file, Palette.Muted, small = true)
        if (request.files.size > FILES)
            Line(stringResource(R.string.gh_request_banner_more, (request.files.size - FILES).toString()), Palette.Muted, small = true)
        if (known) Line(stringResource(R.string.gh_grant_tip_allows_body), Palette.Muted, small = true)
        else Line(stringResource(R.string.android_grant_kind_unknown), Palette.Amber)
        Sending(grants)
        if (known) WideButton(stringResource(R.string.gh_request_grant), grants.canGrant(now, request)) { confirming = true }
        WideButton(stringResource(R.string.gh_request_deny), grants.canAct(now), Palette.Muted) { grants.answer(request, granted = false) }
        if (confirming && repo != GrantRepo.Loading) {
            val name = if (repo is GrantRepo.Named) repo.slug else now.session.repoPath
            Confirmation(
                stringResource(R.string.android_grant_confirm_title, permission, name),
                stringResource(R.string.gh_grant_tip_allows_body),
                stringResource(R.string.gh_request_grant),
                { confirming = false },
            ) {
                grants.answer(request, granted = true)
            }
        }
    }

/** The name stands on a line of its own and is never cut. */
@Composable
private fun Applies(label: Int, name: String) {
    Line(stringResource(label), Palette.Muted, small = true)
    Title(name, mono = true)
}

@Composable
private fun Repository(grants: SessionGrants, now: GrantSituation, request: SharedRepoRequest) =
    Card(Palette.Amber) {
        val issues = request.access == RepoAccess.create_issues
        val known = SessionGrants.known(request)
        if (known) Title(stringResource(if (issues) R.string.shared_repo_request_issues_title else R.string.shared_repo_request_title))
        else Line(stringResource(R.string.android_grant_kind_unknown), Palette.Amber)
        Applies(R.string.android_grant_repo, request.repo)
        Line(request.reason)
        if (known)
            Line(
                stringResource(if (issues) R.string.shared_repo_request_issues_scope else R.string.shared_repo_request_scope),
                Palette.Muted,
                small = true,
            )
        Sending(grants)
        if (known) {
            WideButton(stringResource(R.string.shared_repo_request_session), grants.canGrant(now, request)) {
                grants.answer(request, RepoAnswer.Session)
            }
            if (SessionGrants.takesAlways(request))
                WideButton(stringResource(R.string.shared_repo_request_always), grants.canGrant(now, request)) {
                    grants.answer(request, RepoAnswer.Always)
                }
        }
        WideButton(stringResource(R.string.gh_request_deny), grants.canAct(now), Palette.Muted) {
            grants.answer(request, RepoAnswer.Deny)
        }
    }

/** The critic stopped at a limit and waits for the operator. */
@Composable
private fun Hold(grants: SessionGrants, now: GrantSituation, hold: BlockReason) =
    Card(Palette.Amber) {
        Title(
            stringResource(
                when (HerdPartition.quotaKind(hold)) {
                    BlockReason.QuotaKind.rework -> R.string.hold_quota_rework
                    BlockReason.QuotaKind.review -> R.string.hold_quota_review
                    BlockReason.QuotaKind.error -> R.string.hold_quota_error
                    else -> R.string.chat_block_quota
                }
            )
        )
        for (finding in hold.tail) Line(finding, small = true)
        Sending(grants)
        WideButton(stringResource(R.string.android_quota_resume), grants.canAct(now)) { grants.resolve(hold, resume = true) }
        WideButton(stringResource(R.string.android_quota_dismiss), grants.canAct(now), Palette.Muted) { grants.resolve(hold, resume = false) }
    }

@Composable
private fun Sending(grants: SessionGrants) {
    if (grants.busy != null) StatusLine(stringResource(R.string.ask_result_sending), Palette.Muted)
}

/** What the session may do beyond its own repository's defaults, each with a way to take it back. */
@Composable
fun Grants(grants: SessionGrants, now: GrantSituation) {
    val permissions = now.session.ghGrants.orEmpty()
    val repositories = now.session.sharedRepoGrants.orEmpty()
    grants.revokeNotice?.let { FeedbackLine(it, grants::clearNotice) }
    if (permissions.isEmpty() && repositories.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Title(stringResource(R.string.android_grants_title))
        for (grant in permissions) key(grant.permission) { Given(grants, now, grant) }
        for (grant in repositories) key(grant.repo, grant.access) { Given(grants, now, grant) }
    }
}

@Composable
private fun Given(grants: SessionGrants, now: GrantSituation, grant: GhGrant) {
    val permission =
        if (grant.permission == GhGrant.Permission.unknown_default_open_api) stringResource(R.string.android_unknown)
        else grant.permission.value
    Given(
        stringResource(R.string.gh_grant_menu_label, permission),
        grant.grantedAt,
        grant.grantedBy,
        stringResource(R.string.gh_grant_revoke_action, permission),
        stringResource(R.string.gh_grant_tip_revoke_body),
        grants.canAct(now) && grant.permission != GhGrant.Permission.unknown_default_open_api,
    ) {
        grants.revoke(grant)
    }
}

@Composable
private fun Given(grants: SessionGrants, now: GrantSituation, grant: SharedRepoGrant) {
    val issues = grant.access == RepoAccess.create_issues
    Given(
        stringResource(if (issues) R.string.shared_repo_issues_menu_label else R.string.shared_repo_menu_label, grant.repo),
        grant.grantedAt,
        grant.grantedBy,
        stringResource(if (issues) R.string.shared_repo_issues_revoke_action else R.string.shared_repo_revoke_action, grant.repo),
        stringResource(if (issues) R.string.shared_repo_issues_tip_revoke_body else R.string.shared_repo_tip_revoke_body),
        grants.canAct(now) && grant.access != RepoAccess.unknown_default_open_api,
    ) {
        grants.revoke(grant)
    }
}

@Composable
private fun Given(what: String, at: Long, by: String, revoke: String, consequence: String, enabled: Boolean, onRevoke: () -> Unit) =
    Card {
        var asking by rememberSaveable { mutableStateOf(false) }
        Line(what)
        val token = by.removePrefix("token:")
        val who = if (token == by) stringResource(R.string.gh_grant_by_operator) else stringResource(R.string.gh_grant_by_token, token)
        Line(stringResource(R.string.android_grants_given, DateUtils.getRelativeTimeSpanString(at).toString(), who), Palette.Muted, small = true)
        WideButton(revoke, enabled, Palette.Red) { asking = true }
        if (asking) Confirmation(revoke, consequence, stringResource(R.string.gh_grant_tip_revoke), { asking = false }, onRevoke)
    }

private const val FILES = 3
