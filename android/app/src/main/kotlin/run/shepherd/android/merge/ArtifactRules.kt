package run.shepherd.android.merge

import run.shepherd.android.R
import run.shepherd.android.api.models.SessionArtifact
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/** Which published results a session shows (`ArtifactRowRules.swift`). Their titles and links come from the agent. */
object ArtifactRules {
    private val link = Regex("https://claude\\.ai/(?:code/)?artifact/[A-Za-z0-9_-]{1,64}")

    /** Nothing else is ever opened. */
    fun opens(artifact: SessionArtifact): Boolean = link.matches(artifact.url)

    /**
     * Newest first; of two equally new ones the later entry. Empty once the operator hid them all. A new one
     * comes without that mark and brings the others back.
     */
    fun shown(artifacts: List<SessionArtifact>?): List<SessionArtifact> {
        val valid = artifacts.orEmpty().filter(::opens)
        return if (valid.all { it.hiddenAt != null }) emptyList() else valid.reversed().sortedByDescending { it.updatedAt }
    }

    /** [age] says how long ago it was published. */
    fun facts(artifact: SessionArtifact, age: String): Words =
        words(R.string.artifactrow_menu_facts, artifact.versions, age)

    fun cardFacts(artifact: SessionArtifact, count: Int, age: String): Words =
        if (count > 1) words(R.string.native_ios_artifact_newest_facts, count, age) else facts(artifact, age)
}
