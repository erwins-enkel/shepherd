package run.shepherd.android.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.stringResource
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.IssueRef
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.task.LinkedIssue
import run.shepherd.android.task.TaskDraft

/** A task on [issue], as the New Task form prepares it. */
@Composable
fun issueTask(repo: String, issue: IssueRef, provider: AgentProvider? = null): TaskDraft {
    val prompt = stringResource(R.string.newtask_issue_prompt_template, issue.number.toString(), issue.title)
    return TaskDraft(prompt = prompt, repo = repo, issue = LinkedIssue(issue, prompt), provider = provider)
}

/** Puts a prepared task into the New Task form, and asks first if that still holds something else. [onProposed] opens the form. */
@Composable
fun taskProposal(connection: ServerConnection, onProposed: () -> Unit): (TaskDraft) -> Unit {
    var proposal by remember { mutableStateOf<TaskDraft?>(null) }
    val propose = { draft: TaskDraft ->
        connection.newTask.propose(draft)
        onProposed()
    }
    proposal?.let { draft ->
        Confirmation(
            stringResource(R.string.android_next_replace_draft),
            stringResource(R.string.android_next_replace_draft_body),
            stringResource(R.string.android_next_replace_draft_confirm),
            { proposal = null },
        ) {
            propose(draft)
        }
    }
    return { draft ->
        // While a start is under way the form shows that instead.
        if (connection.newTask.draft.hasContent && connection.newTask.starting == null) proposal = draft else propose(draft)
    }
}
