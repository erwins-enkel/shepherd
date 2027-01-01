package run.shepherd.android.repo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import run.shepherd.android.api.models.RepoRoles as Roles
import run.shepherd.android.api.models.RepoRolesPatch
import run.shepherd.android.api.models.RepoRolesResult
import run.shepherd.android.server.RepoServer

/** Who reviews and who merges. Saved in a commit of its own, from [machine] (`IOSRepoRolesSection.swift`). */
class RepoRoles(private val slug: String, val machine: String, private val server: RepoServer, scope: CoroutineScope) :
    RepoState<RepoRolesResult>(scope) {
    private var typedReviewer by mutableStateOf<String?>(null)
    private var typedMerger by mutableStateOf<String?>(null)

    /** What an open pull request says counts over what is committed, as on the web. */
    private val current: Roles?
        get() = value?.let { it.pending?.roles ?: it.roles }

    val reviewer: String
        get() = typedReviewer ?: current?.reviewer.orEmpty()

    val merger: String
        get() = typedMerger ?: current?.merger.orEmpty()

    val changed: Boolean
        get() = current?.let { reviewer.trim() != it.reviewer.orEmpty() || merger.trim() != it.merger.orEmpty() } == true

    override suspend fun fetch() = server.roles(slug, machine)

    fun typeReviewer(login: String) {
        if (editable) typedReviewer = login
    }

    fun typeMerger(login: String) {
        if (editable) typedMerger = login
    }

    fun save() {
        if (!changed) return
        val patch = RepoRolesPatch(reviewer.trim().ifEmpty { null }, merger.trim().ifEmpty { null })
        save({ server.saveRoles(slug, machine, patch) }) {
            typedReviewer = null
            typedMerger = null
            adopt(it)
        }
    }
}
