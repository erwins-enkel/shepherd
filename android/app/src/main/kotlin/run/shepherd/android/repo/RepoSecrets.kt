package run.shepherd.android.repo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.RepoSecret
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.RefusedException
import run.shepherd.android.server.RepoSave
import run.shepherd.android.server.RepoServer
import run.shepherd.android.server.ServerProblemException

/**
 * The secrets a repository's agents get (`IOSRepoSecretsControl.swift`). The server never sends a value. One
 * that is typed is only here, until it is saved or the screen closes. Used from the main thread only.
 */
class RepoSecrets(private val path: String, private val server: RepoServer, private val scope: CoroutineScope) {
    /** Null until they were read once. */
    var list by mutableStateOf<List<RepoSecret>?>(null)
        private set

    /** [list] is missing or may be out of date. */
    var loadFailed by mutableStateOf(false)
        private set

    var busy by mutableStateOf(false)
        private set

    var name by mutableStateOf("")
        private set

    var value by mutableStateOf("")
        private set

    /** What is wrong with what was typed. */
    var error by mutableStateOf<Words?>(null)
        private set

    /** The secret that gets a new value. */
    var replacing by mutableStateOf<String?>(null)
        private set

    var newValue by mutableStateOf("")
        private set

    /** What became of the last change. */
    var feedback by mutableStateOf<Feedback?>(null)
        private set

    fun load() = run { read() }

    fun typeName(text: String) {
        name = text
        error = null
    }

    fun typeValue(text: String) {
        value = text
        error = null
    }

    fun typeNewValue(text: String) {
        newValue = text
    }

    fun openReplace(secret: String) {
        newValue = ""
        replacing = secret
    }

    fun closeReplace() {
        newValue = ""
        replacing = null
    }

    fun dismissFeedback() {
        feedback = null
    }

    /** The screen closed. */
    fun leave() {
        closeReplace()
        name = ""
        value = ""
        error = null
        feedback = null
    }

    fun add() {
        val secret = name.trim()
        // Without the list nobody knows whether the name is taken, and saving would replace that secret.
        val known = list?.takeIf { !loadFailed } ?: return
        error =
            when {
                !namePattern.matches(secret) -> words(R.string.automation_secrets_err_name)
                known.any { it.name == secret } -> words(R.string.automation_secrets_err_exists)
                blank(value) -> words(R.string.automation_secrets_err_value)
                else -> null
            }
        if (error == null)
            put(secret, value) {
                name = ""
                value = ""
            }
    }

    fun replace() {
        val secret = replacing ?: return
        if (blank(newValue)) feedback = Feedback(words(R.string.automation_secrets_err_value), Feedback.Tone.Failed)
        else put(secret, newValue, ::closeReplace)
    }

    fun delete(secret: String) =
        change(
            secret,
            { server.deleteSecret(path, secret) },
            R.string.automation_secrets_deleted,
            R.string.automation_secrets_delete_failed,
        ) {
            list = list?.filter { it.name != secret }
        }

    private fun put(secret: String, value: String, saved: () -> Unit) =
        change(
            secret,
            { server.putSecret(path, secret, value) },
            R.string.automation_secrets_saved,
            R.string.automation_secrets_save_failed,
            saved,
        )

    private fun change(secret: String, send: suspend () -> RepoSave<Unit>, done: Int, failed: Int, saved: () -> Unit) = run {
        feedback = null
        val result = send()
        feedback =
            when (result) {
                is RepoSave.Done -> {
                    saved()
                    Feedback(words(done, secret), Feedback.Tone.Done)
                }
                is RepoSave.Refused -> Feedback(refusal(result.reason, secret, failed), Feedback.Tone.Failed)
                RepoSave.Offline -> Feedback(words(failed, secret), Feedback.Tone.Failed)
                is RepoSave.Unclear -> Feedback(words(R.string.android_repo_secret_unconfirmed, secret), Feedback.Tone.Warning)
            }
        if (result is RepoSave.Done || result is RepoSave.Unclear) read()
    }

    private suspend fun read() {
        try {
            list = server.secrets(path)
            loadFailed = false
        } catch (_: ServerProblemException) {
            loadFailed = true
        } catch (_: RefusedException) {
            loadFailed = true
        }
    }

    private fun run(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        scope.launch {
            block()
            busy = false
        }
    }

    companion object {
        private val namePattern = Regex("[A-Za-z_][A-Za-z0-9_]{0,63}")

        /** The server drops one line break at the end. */
        private fun blank(value: String) = value.removeSuffix("\n").removeSuffix("\r").isEmpty()

        /** By the server's code. Its own words are never shown. */
        private fun refusal(code: String, secret: String, fallback: Int): Words =
            when (code) {
                "invalid-name" -> words(R.string.automation_secrets_err_name)
                "reserved-name" -> words(R.string.automation_secrets_err_reserved, secret)
                "invalid-value" -> words(R.string.automation_secrets_err_invalid_value, secret)
                "too-many" -> words(R.string.automation_secrets_err_too_many)
                "insufficient_scope" -> words(R.string.automation_secrets_err_scope)
                "unavailable", "agent secrets unavailable" -> words(R.string.automation_secrets_err_unavailable)
                else -> words(fallback, secret)
            }
    }
}
