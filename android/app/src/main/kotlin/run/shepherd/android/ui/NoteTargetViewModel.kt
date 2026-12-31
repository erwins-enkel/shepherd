package run.shepherd.android.ui

import androidx.lifecycle.ViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import run.shepherd.android.push.NoteTarget

/** The tapped notification, kept until the saved servers are read and its session can open. */
class NoteTargetViewModel : ViewModel() {
    val target = MutableStateFlow<NoteTarget?>(null)
}
