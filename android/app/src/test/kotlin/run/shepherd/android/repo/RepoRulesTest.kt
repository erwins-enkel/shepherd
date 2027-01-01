package run.shepherd.android.repo

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.RepoConfigPatch
import run.shepherd.android.api.models.RepoRules
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.task.repo

/** The cases of `RepoSettingsFormTests.swift` and the rules in `IOSRepoSettingsTests.swift`. */
class RepoRulesTest {
    private fun values(patch: RepoConfigPatch) =
        jsonFields(patch).mapValues { (_, value) -> (value as JsonPrimitive).content.toBooleanStrict() }.toList().toTypedArray()

    @Test
    fun `a merge mode is saved in both fields`() {
        for (mode in MergeMode.entries) {
            val patch = RepoSettingsForm.mergePatch(mode)
            assertEquals(setOf("draftMode", "autoMergeEnabled"), jsonFields(patch).keys)
            assertEquals((mode == MergeMode.Draft) to (mode == MergeMode.Auto), patch.draftMode!! to patch.autoMergeEnabled!!)
            assertEquals(mode, RepoSettingsForm.effectiveMergeMode(config(*values(patch))))
        }
        assertEquals(MergeMode.Draft, RepoSettingsForm.mergeMode(draft = true, auto = true))
        assertEquals(MergeMode.Manual, RepoSettingsForm.effectiveMergeMode(config("draftMode" to true, "repoMode" to "lightweight")))
        assertEquals(MergeMode.Auto, RepoSettingsForm.effectiveMergeMode(config("autoMergeEnabled" to true, "repoMode" to "lightweight")))
    }

    @Test
    fun `a level sets six fields and is recognised again`() {
        val six = setOf("criticEnabled", "autoAddressEnabled", "autopilotEnabled", "autoDrainEnabled", "autoMergeEnabled", "draftMode")
        for (level in AutonomyLevel.entries) {
            val patch = RepoSettingsForm.autonomyPatch(level)
            assertEquals(six, jsonFields(patch).keys)
            val config = config(*values(patch), "planGateEnabled" to true, "sandboxProfile" to "standard")
            assertEquals(level, RepoSettingsForm.autonomyLevel(config))
            val handled = AutonomyStep.entries.filter { RepoSettingsForm.shepherdHandles(it, config) }.toSet()
            val expected =
                buildSet {
                    add(AutonomyStep.Plan)
                    if (level != AutonomyLevel.OnCall) addAll(listOf(AutonomyStep.Stops, AutonomyStep.Review, AutonomyStep.Fix))
                    if (level.needsForge) add(AutonomyStep.Pickup)
                    if (level == AutonomyLevel.Full) add(AutonomyStep.Merge)
                }
            assertEquals(expected, handled)
        }
    }

    @Test
    fun `a level goes by what takes effect`() {
        fun level(from: AutonomyLevel, vararg more: Pair<String, Any?>) =
            RepoSettingsForm.autonomyLevel(config(*values(RepoSettingsForm.autonomyPatch(from)), *more))
        val local = "repoMode" to "lightweight"
        assertEquals(AutonomyLevel.OnCall, level(AutonomyLevel.OnCall, "autoAddressEnabled" to true))
        assertNull(level(AutonomyLevel.Review, "draftMode" to true))
        assertEquals(AutonomyLevel.Review, level(AutonomyLevel.Review, "draftMode" to true, local))
        assertEquals(AutonomyLevel.Review, level(AutonomyLevel.Backlog, local))
        assertNull(level(AutonomyLevel.Backlog, local, "autoMergeEnabled" to true))
    }

    @Test
    fun `an inherited value is only named when it is known`() {
        assertEquals(AgentProvider.codex, RepoSettingsForm.effectiveProvider(config(), AgentProvider.codex))
        assertEquals(AgentProvider.claude, RepoSettingsForm.effectiveProvider(config("agentProvider" to "claude"), AgentProvider.codex))
        assertNull(RepoSettingsForm.effectiveProvider(config(), null))
        assertEquals("standard", RepoSettingsForm.effectiveSandbox(config("sandboxDefaultProfile" to "standard")))
        assertEquals("trusted", RepoSettingsForm.effectiveSandbox(config("sandboxProfile" to "trusted", "sandboxDefaultProfile" to "standard")))
        assertNull(RepoSettingsForm.effectiveSandbox(config("sandboxProfile" to "bogus")))
        assertEquals(INHERIT, RepoSettingsForm.shownSandbox(config("sandboxProfile" to "bogus")))
    }

    @Test
    fun `hints follow what takes effect`() {
        val both = arrayOf<Pair<String, Any?>>("autoDrainEnabled" to true, "sandboxDefaultProfile" to "standard", "noPrCi" to true)
        assertEquals(2, RepoSettingsForm.hints(config(*both)).size)
        assertEquals(emptyList(), RepoSettingsForm.hints(config(*both, "repoMode" to "lightweight")))
        assertEquals(1, RepoSettingsForm.hints(config(*both, "mergeWithoutCi" to true)).size)
    }

    @Test
    fun `a bot's login is checked before it is saved`() {
        assertEquals(BotCheck.Valid("coderabbitai"), ReviewRules.checkBot(" CodeRabbitAI[bot] ", emptyList()))
        assertEquals(BotCheck.Invalid.Empty, ReviewRules.checkBot(" [bot]", emptyList()))
        assertEquals(BotCheck.Invalid.Malformed, ReviewRules.checkBot("-x", emptyList()))
        assertEquals(BotCheck.Invalid.Malformed, ReviewRules.checkBot("a".repeat(40), emptyList()))
        assertEquals(BotCheck.Invalid.Duplicate, ReviewRules.checkBot("Claude", listOf("claude")))
        assertEquals(BotCheck.Invalid.Full, ReviewRules.checkBot("x", List(20) { "b$it" }))
        assertTrue(ReviewRules.isPreset(ReviewRules.presetBots.reversed()))
        assertFalse(ReviewRules.isPreset(listOf("claude")))
    }

    @Test
    fun `Claude Code Review names why it is locked`() {
        assertFalse(ReviewRules.claudeReviewSupported(config()))
        val on = config("criticEnabled" to true, "claudeReviewSkipsCritic" to true)
        assertTrue(ReviewRules.claudeReviewSupported(on) && ReviewRules.claudeReviewOn(on))
        assertNull(ReviewRules.claudeReviewLock(on))
        val noCritic = on.copy(criticEnabled = false)
        assertFalse(ReviewRules.claudeReviewOn(noCritic))
        assertEquals(R.string.automation_claudereview_needs_critic, ReviewRules.claudeReviewLock(noCritic))
        val local = on.copy(repoMode = "lightweight")
        assertFalse(ReviewRules.claudeReviewOn(local))
        assertEquals(R.string.automation_lightweight_unavailable, ReviewRules.claudeReviewLock(local))
        val waits = on.copy(draftMode = true, signoffAuthority = "critic")
        assertEquals(R.string.automation_claudereview_needs_signoff, ReviewRules.claudeReviewLock(waits))
    }

    @Test
    fun `a draft moves a sign-off that would never come`() {
        val replaced = config("criticEnabled" to true, "claudeReviewSkipsCritic" to true, "signoffAuthority" to "critic")
        assertEquals("human", ReviewRules.mergePatch(MergeMode.Draft, replaced).signoffAuthority)
        assertNull(ReviewRules.mergePatch(MergeMode.Draft, replaced.copy(claudeReviewSkipsCritic = false)).signoffAuthority)
        assertNull(ReviewRules.mergePatch(MergeMode.Auto, replaced).signoffAuthority)
    }

    @Test
    fun `the rules are those of the contract`() {
        val descriptor = RepoRules.serializer().descriptor
        assertEquals(List(descriptor.elementsCount, descriptor::getElementName).toSet(), RepoRule.entries.map { it.key }.toSet())
    }

    @Test
    fun `a value says where it comes from`() {
        fun source(mode: String, vararg sources: Pair<String, String>, keys: List<String> = listOf("criticEnabled")) =
            SettingSource.of(config("fieldSources" to sources.toMap(), "repoMode" to mode), *keys.toTypedArray())
        assertEquals(SettingSource.ProjectFile, source("github", "criticEnabled" to "repo"))
        assertEquals(SettingSource.NotShared, source("github", "criticEnabled" to "rechner"))
        assertEquals(SettingSource.LocalOnly, source("lightweight", "criticEnabled" to "rechner"))
        assertEquals(SettingSource.Machine, source("github", "maxAuto" to "rechner", keys = listOf("maxAuto")))
        assertEquals(SettingSource.Unknown, source("github"))
        assertEquals(SettingSource.Unknown, source("github", "criticEnabled" to "elsewhere"))
        val two = listOf("criticEnabled", "draftMode")
        assertEquals(SettingSource.NotShared, source("github", "criticEnabled" to "repo", "draftMode" to "rechner", keys = two))
        assertEquals(SettingSource.Unknown, source("github", "criticEnabled" to "repo", keys = two))
    }

    @Test
    fun `values are shown in words`() {
        assertEquals(words(R.string.native_repo_on), valueWords(RepoRule.Critic, JsonPrimitive(true)))
        assertEquals(words(R.string.signoff_authority_human), valueWords(RepoRule.Signoff, JsonPrimitive("human")))
        // A label that is called "true" isn't a switch.
        assertEquals(run.shepherd.android.herd.Words.Plain("true"), valueWords(RepoRule.AutoLabel, JsonPrimitive("true")))
        assertEquals(run.shepherd.android.herd.Words.Plain("—"), valueWords(RepoRule.ClaudeReview, null))
        assertEquals(setOf("criticEnabled"), proposed(waiting, setOf("criticEnabled", "draftMode")).keys)
        assertEquals(emptyMap(), proposed(waiting, setOf("draftMode")))
    }

    @Test
    fun `a search finds a setting by name, description and section`() {
        val text = { id: Int -> "text $id" }
        fun find(id: Int) = RepoSetting.search.matching(" ${text(id).uppercase()} ", text).map { it.target }
        assertEquals(emptyList(), RepoSetting.search.matching("   ", text))
        assertEquals(emptyList(), RepoSetting.search.matching("zz", text))
        assertEquals(listOf(RepoSetting.Provider), find(R.string.automation_coding_cli_label))
        assertEquals(listOf(RepoSetting.Chain), find(R.string.reposettings_chain_desc))
        assertEquals(listOf(RepoSetting.Autonomy, RepoSetting.Chain), find(R.string.reposettings_section_autonomy))
        assertEquals(RepoSetting.entries, RepoSetting.search.map { it.target })
        val rules = ProjectSetting.search.matching(text(R.string.native_repo_leader), text).map { it.target }
        assertEquals(listOf(RepoRule.AutoDrain, RepoRule.AlongsideEpics, RepoRule.AllPrs).map { ProjectSetting.Rule(it) }, rules)
    }

    @Test
    fun `projects of one name stay apart and have one server each`() {
        val (a, b) = List(2) { UUID.randomUUID() }
        fun at(path: String, slug: String?) = repo("app").copy(path = path, remoteSlug = slug)
        val mirrored = listOf(session(repo = "/home/app").copy(remoteSlug = "third/app"), session(repo = "/home/app"))
        val targets =
            RepoTargets.of(
                "app",
                listOf(
                    TargetSource(a, listOf(at("/a/app", "Owner/app"), at("/b/app", "other/app"), at("/c/app", null), at("/a/web", "x/web")), emptyList()),
                    TargetSource(b, listOf(at("/linux/app", "owner/app"), at("/c/app", "")), mirrored),
                ),
            )
        val expected = listOf(a to "owner/app", a to "other/app", a to null, b to null, b to "third/app")
        assertEquals(expected, targets.map { it.server to it.slug })
        assertEquals("/a/app", targets.first().path)
        assertNull(targets.last().path)
    }
}

/** The cases of `RepoProjectDraftTests.swift` and `RepoRuleMergeTests.swift`. */
class RepoDraftTest {
    private val on = JsonPrimitive(true)
    private val draft = RepoProjectDraft(rules())

    @Test
    fun `two edits become one sparse patch`() {
        val edited = draft.edited(RepoRule.Critic, on).edited(RepoRule.PlanGate, on)
        assertEquals(2, edited.changes.size)
        assertEquals("""{"rules":{"criticEnabled":true,"planGateEnabled":true}}""", body(edited.patch()))
        assertEquals(JsonPrimitive(false), edited.changeOf(RepoRule.Critic)?.before)
        assertNull(edited.changeOf(RepoRule.Draft))
    }

    @Test
    fun `a rule an older server doesn't know is only sent once it is switched on`() {
        assertNull(draft[RepoRule.AlongsideEpics])
        val edited = draft.edited(RepoRule.AlongsideEpics, on)
        assertEquals("""{"rules":{"labelDrainAlongsideEpics":true}}""", body(edited.patch()))
    }

    @Test
    fun `an edit that is undone is none`() {
        val edited = draft.edited(RepoRule.Effort, JsonPrimitive("high")).edited(RepoRule.Effort, JsonPrimitive(INHERIT))
        assertEquals(emptyList(), edited.changes)
    }

    @Test
    fun `draft and automatic merge exclude each other`() {
        val auto = draft.edited(RepoRule.AutoMerge, on)
        val drafts = auto.edited(RepoRule.Draft, on)
        assertEquals(listOf(RepoRule.Draft), drafts.changes.map { it.rule })
        assertEquals(listOf(RepoRule.AutoMerge), drafts.edited(RepoRule.AutoMerge, on).changes.map { it.rule })
        val replaced = RepoProjectDraft(rules("criticEnabled" to true, "claudeReviewSkipsCritic" to true, "signoffAuthority" to "critic"))
        assertEquals("human", replaced.edited(RepoRule.Draft, on).text(RepoRule.Signoff))
    }

    @Test
    fun `edits move to newly read rules, except those in effect by now`() {
        val edited = draft.edited(RepoRule.Critic, on).edited(RepoRule.Effort, JsonPrimitive("high"))
        val rebased = edited.rebasedOn(rules("criticEnabled" to true, "planGateEnabled" to true))
        assertEquals(listOf(RepoRule.Effort), rebased.changes.map { it.rule })
        assertTrue(rebased.on(RepoRule.PlanGate))
        // It doesn't come back when the rule changes again.
        assertEquals(listOf(RepoRule.Effort), rebased.rebasedOn(rules()).changes.map { it.rule })
    }

    private val mac = config("autoDrainEnabled" to true)
    private val linux = config("autoDrainEnabled" to true, "criticEnabled" to true, "defaultModel" to "custom", "maxAuto" to 8)
    private val merge = RepoRuleMerge(project(machine("mac", mac), machine("linux", linux), rules = rules("autoDrainEnabled" to true)))

    @Test
    fun `a merge saves all rules and no machine value`() {
        assertEquals(listOf(RepoRule.Critic, RepoRule.Model), merge.differing)
        val chosen = merge.copy(selections = mapOf(RepoRule.Critic to "linux", RepoRule.Model to "mac"))
        assertFalse(chosen.ready, "Both take backlog work, so one has to lead")
        val ready = chosen.copy(leader = "linux")
        assertTrue(ready.ready)
        val sent = ShepherdJson.parseToJsonElement(body(ready.patch())).jsonObject
        val rules = sent["rules"] as JsonObject
        assertEquals(merge.rules.map { it.key }.toSet(), rules.keys)
        assertEquals(listOf(on, JsonPrimitive(INHERIT), on), listOf("criticEnabled", "defaultModel", "autoDrainEnabled").map(rules::get))
        assertEquals(JsonPrimitive("linux"), sent["leitrechner"])
        assertEquals(merge.rules.size - 2, merge.equal.size)
    }

    @Test
    fun `a merge needs a known value and a reachable lead machine`() {
        val offline = RepoRuleMerge(project(machine("mac", mac), machine("linux", linux, reachable = false)), leader = "mac")
        assertFalse(offline.copy(selections = mapOf(RepoRule.Critic to "linux", RepoRule.Model to "missing")).ready)
        val chosen = offline.copy(selections = mapOf(RepoRule.Critic to "linux", RepoRule.Model to "mac"))
        assertTrue(chosen.ready)
        assertFalse(chosen.copy(leader = "linux").ready)
    }

    @Test
    fun `without a lead machine the patch clears it`() {
        val merge = RepoRuleMerge(project(machine("mac", config()), machine("linux", config("criticEnabled" to true))))
        assertFalse(merge.needsLeader)
        assertTrue(body(merge.copy(selections = mapOf(RepoRule.Critic to "mac")).patch()).endsWith(""","leitrechner":null}"""))
    }

    @Test
    fun `lists are compared by their content`() {
        fun bots(vararg names: String) = config("reviewFeedbackBots" to names.toList())
        val rules = rules("reviewFeedbackBots" to listOf("a"))
        assertEquals(emptyList(), RepoRuleMerge(project(machine("mac", bots("a")), machine("linux", bots("a")), rules = rules)).differing)
        val saved = RepoProjectDraft(rules)
        assertEquals(emptyList(), saved.edited(RepoRule.FeedbackBots, JsonArray(listOf(JsonPrimitive("a")))).changes)
        assertNotNull(saved.edited(RepoRule.FeedbackBots, JsonArray(emptyList())).changeOf(RepoRule.FeedbackBots))
    }
}
