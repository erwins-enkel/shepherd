package run.shepherd.android.herd

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.SessionStatus

/** The cases of `HerdPartitionTests.swift` and, for repositories, `IOSHerdRepoLayoutTests.swift`. */
class HerdPartitionTest {
    private fun shown(
        sessions: List<run.shepherd.android.api.models.Session>,
        lens: HerdLens = HerdLens.Ready,
        workingBlocked: Map<String, Boolean> = emptyMap(),
        inReview: (String) -> Boolean = { false },
        stage: (String) -> HerdStage = { HerdStage.Active },
    ) = HerdPartition.shown(sessions, lens, { HerdPartition.displayStatus(it, workingBlocked) }, { stage(it.id) }, { inReview(it.id) }).map { it.id }

    @Test
    fun `working while blocked repaints only blocked sessions`() {
        val blocked = session("a", SessionStatus.blocked)
        val idle = session("b", SessionStatus.idle)
        assertEquals(SessionStatus.running, HerdPartition.displayStatus(blocked, mapOf("a" to true)))
        assertEquals(SessionStatus.blocked, HerdPartition.displayStatus(blocked, mapOf("a" to false)))
        assertEquals(SessionStatus.blocked, HerdPartition.displayStatus(blocked, emptyMap()))
        assertEquals(SessionStatus.idle, HerdPartition.displayStatus(idle, mapOf("b" to true)))
    }

    @Test
    fun `a group is explained as on the web, and two are not`() {
        assertEquals(R.string.herd_help_reviewing, HerdStage.ReviewerRunning.help)
        assertEquals(R.string.herd_help_your_turn, HerdStage.AwaitingMerge.help)
        assertEquals(setOf(HerdStage.NeedsRework, HerdStage.BranchProtectionBlocked), HerdStage.entries.filter { it.help == null }.toSet())
    }

    @Test
    fun `a command in the background repaints only resting sessions`() {
        val busy = mapOf("a" to true)
        fun shown(status: SessionStatus) = HerdPartition.displayStatus(session("a", status), emptyMap(), busy)
        assertEquals(SessionStatus.running, shown(SessionStatus.idle))
        assertEquals(SessionStatus.running, shown(SessionStatus.done))
        assertEquals(SessionStatus.blocked, shown(SessionStatus.blocked))
        assertEquals(SessionStatus.archived, shown(SessionStatus.archived))
    }

    @Test
    fun `repo chips count live sessions and are sorted`() {
        val chips =
            HerdPartition.repoChips(
                listOf(
                    session("a", repo = "/repos/zulu"),
                    session("b", repo = "/repos/alpha"),
                    session("c", repo = "/repos/alpha"),
                    session("d", SessionStatus.archived, "/repos/gone"),
                )
            )
        assertEquals(listOf("alpha" to 2, "zulu" to 1), chips.map { it.name to it.count })
        assertEquals(setOf("/repos/alpha"), chips.first().paths)
    }

    @Test
    fun `repo chips sort as a person does`() {
        val names = listOf("repo10", "repo9", "Ärger", "apple")
        val chips = HerdPartition.repoChips(names.map { session(it, repo = "/repos/$it") })
        assertEquals(listOf("apple", "Ärger", "repo9", "repo10"), chips.map { it.name })
    }

    @Test
    fun `an empty repo filter means everything`() {
        val sessions = listOf(session("a", repo = "/repos/a"), session("b", repo = "/repos/b"))
        assertEquals(2, HerdPartition.filter(sessions, emptySet()).size)
        assertEquals(listOf("b"), HerdPartition.filter(sessions, setOf("/repos/b")).map { it.id })
    }

    @Test
    fun `ready drops running sessions and stages where someone else is up`() {
        val sessions =
            listOf(
                session("run", SessionStatus.running),
                session("idle", SessionStatus.idle),
                session("blocked", SessionStatus.blocked),
            )
        assertEquals(listOf("idle", "blocked"), shown(sessions))
        assertEquals(listOf("idle"), shown(sessions, workingBlocked = mapOf("blocked" to true)))
        for (stage in listOf(HerdStage.CiRunning, HerdStage.WaitingOnReviewer, HerdStage.WaitingOnMerger, HerdStage.Merging, HerdStage.Shelved))
            assertEquals(emptyList(), shown(sessions) { stage })
        assertEquals(2, shown(sessions) { HerdStage.CiFailed }.size, "a failed CI run is the operator's")
    }

    @Test
    fun `ready always keeps a clean terminal`() {
        val sessions =
            listOf(
                session("shell-run", SessionStatus.running).copy(terminal = true),
                session("shell-idle").copy(terminal = true),
                session("agent", SessionStatus.running),
            )
        val ids = shown(sessions, inReview = { true }) { HerdStage.WaitingOnReviewer }
        assertEquals(listOf("shell-run", "shell-idle"), ids)
    }

    @Test
    fun `ready drops sessions with a review in flight`() {
        val sessions = listOf("reviewed", "mine").map { session(it).copy(readyToMerge = true) }
        assertEquals(listOf("mine"), shown(sessions, inReview = { it == "reviewed" }) { HerdStage.Ready })
    }

    @Test
    fun `all shows everything`() {
        assertEquals(listOf("a", "b"), shown(listOf(session("a", SessionStatus.running), session("b")), HerdLens.All))
    }

    @Test
    fun `a merge mark expires after a day`() {
        val session = session()
        assertTrue(HerdPartition.isMerging(session.copy(mergingSince = NOW - 1_000), NOW))
        assertFalse(HerdPartition.isMerging(session.copy(mergingSince = NOW - 25 * 60 * 60 * 1_000), NOW))
        assertFalse(HerdPartition.isMerging(session, NOW))
    }

    @Test
    fun `groups follow the stage order, drop empty ones and keep the server's order`() {
        val stages =
            mapOf(
                "fail" to HerdStage.CiFailed,
                "ci" to HerdStage.CiRunning,
                "rework" to HerdStage.ReworkRunning,
                "review" to HerdStage.ReviewerRunning,
            )
        val sessions = listOf("fail", "z", "ci", "rework", "review", "a").map { session(it) }
        val groups = HerdPartition.groups(sessions) { stages[it.id] ?: HerdStage.Active }
        assertEquals(
            listOf(
                HerdStage.Active,
                HerdStage.ReviewerRunning,
                HerdStage.ReworkRunning,
                HerdStage.CiRunning,
                HerdStage.CiFailed,
            ),
            groups.map { it.stage },
        )
        assertEquals(listOf("z", "a"), groups.first().sessions.map { it.id })
    }

    @Test
    fun `the stages are in the order of the web app`() {
        assertEquals(15, HerdStage.entries.size)
        assertEquals(HerdStage.Active, HerdStage.entries.first())
        assertEquals(
            listOf(HerdStage.AwaitingMerge, HerdStage.Ready, HerdStage.Merging, HerdStage.Merged, HerdStage.Shelved),
            HerdStage.entries.takeLast(5),
        )
    }

    @Test
    fun `every stage has a heading except active`() {
        for (stage in HerdStage.entries)
            if (stage == HerdStage.Active) assertNull(stage.headingKey()) else assertNotNull(stage.headingKey(), "$stage")
    }

    @Test
    fun `waiting headings name the handoff when there is one`() {
        fun heading(stage: HerdStage, vararg who: String?) =
            HerdPartition.heading(
                HerdGroup(stage, who.indices.map { session("$it") }),
                who.withIndex().associate { (i, name) -> "$i" to git().copy(handoffWho = name) },
            )
        val reviewer = HerdStage.WaitingOnReviewer
        val merger = HerdStage.WaitingOnMerger
        assertEquals(words(R.string.herd_waiting_reviewer_group, "ada", 2), heading(reviewer, "ada", "ada"))
        assertEquals(words(R.string.herd_waiting_reviewer_group_multi, 2), heading(reviewer, "ada", "bob"))
        assertEquals(words(R.string.herd_waiting_reviewer_group_multi, 2), heading(reviewer, "ada", null))
        assertEquals(words(R.string.herd_waiting_reviewer_group_maintainers, 2), heading(reviewer, null, ""))
        assertEquals(words(R.string.herd_waiting_merger_group, "ada", 1), heading(merger, "ada"))
        assertEquals(words(R.string.herd_waiting_merger_group_multi, 2), heading(merger, "ada", "bob"))
        assertEquals(words(R.string.herd_waiting_merger_group_maintainers, 1), heading(merger, null))
        assertEquals(words(R.string.herd_ready_group, 1), heading(HerdStage.Ready, "ada"), "takes no name")
        assertNull(heading(HerdStage.Active, "ada"))
    }

    @Test
    fun `a quota block names its kind, except for the plan's`() {
        fun kind(shape: BlockReason.Shape, kind: BlockReason.QuotaKind?) =
            HerdPartition.quotaKind(BlockReason(shape, emptyList(), emptyList(), quotaKind = kind))
        val quota = BlockReason.Shape.quota
        assertEquals(BlockReason.QuotaKind.rework, kind(quota, BlockReason.QuotaKind.rework))
        assertEquals(BlockReason.QuotaKind.review, kind(quota, BlockReason.QuotaKind.review))
        assertNull(kind(quota, BlockReason.QuotaKind.plan))
        assertNull(kind(quota, BlockReason.QuotaKind.unknown_default_open_api))
        assertNull(kind(BlockReason.Shape.stall, null))
        assertNull(kind(BlockReason.Shape.unknown_default_open_api, BlockReason.QuotaKind.rework))
        assertNull(HerdPartition.quotaKind(null))
    }

    @Test
    fun `an unknown status is never hidden`() {
        val sessions = listOf(session("known"), session("alien", SessionStatus.unknown_default_open_api))
        assertEquals(listOf("known", "alien"), shown(sessions, workingBlocked = mapOf("alien" to true)))
        assertEquals(2, HerdPartition.repoChips(sessions).single().count)
        assertNull(HerdStatus.of(SessionStatus.unknown_default_open_api, HerdStage.Ready))
    }

    @Test
    fun `the counted status goes by what is shown before the stage`() {
        for (stage in listOf(HerdStage.AwaitingMerge, HerdStage.Ready)) {
            assertEquals(HerdStatus.Merge, HerdStatus.of(SessionStatus.idle, stage))
            assertEquals(HerdStatus.Merge, HerdStatus.of(SessionStatus.done, stage))
            assertEquals(HerdStatus.Running, HerdStatus.of(SessionStatus.running, stage))
            assertEquals(HerdStatus.Blocked, HerdStatus.of(SessionStatus.blocked, stage))
        }
        assertEquals(HerdStatus.Idle, HerdStatus.of(SessionStatus.idle, HerdStage.Active))
        assertNull(HerdStatus.of(SessionStatus.done, HerdStage.Active))
        assertNull(HerdStatus.of(SessionStatus.archived, HerdStage.Ready))
    }

    @Test
    fun `a shelved session counts only while it works`() {
        for (status in SessionStatus.entries)
            assertEquals(HerdStatus.Running.takeIf { status == SessionStatus.running }, HerdStatus.of(status, HerdStage.Shelved), "$status")
    }

    @Test
    fun `repo sections combine checkouts by name and keep the stage order`() {
        val sessions =
            listOf(
                session("green", repo = "/one/zebra"),
                session("busy", SessionStatus.running, "/one/zebra"),
                session("apple", repo = "/one/apple"),
                session("stuck", SessionStatus.blocked, "/two/zebra"),
            )
        val groups =
            HerdPartition.groups(sessions) { if (it.id == "green") HerdStage.AwaitingMerge else HerdStage.Active }
        val sections = HerdPartition.repoSections(groups, mapOf("stuck" to true))

        assertEquals(listOf("apple", "zebra"), sections.map { it.name })
        val zebra = sections.last()
        assertEquals(listOf("busy", "stuck", "green"), zebra.rows.map { it.session.id })
        assertEquals(mapOf(HerdStatus.Running to 2, HerdStatus.Merge to 1), zebra.counts)
        assertEquals(listOf(null, null, R.string.topbar_merge_label), zebra.rows.map { it.stageTag })
    }

    @Test
    fun `waiting rows carry their stage in the repo layout`() {
        assertEquals(
            R.string.herd_stage_name_waiting_reviewer,
            RepoRow(session(), HerdStage.WaitingOnReviewer, HerdStatus.Idle).stageTag,
        )
        assertEquals(
            R.string.herd_stage_name_waiting_merger,
            RepoRow(session(), HerdStage.WaitingOnMerger, null).stageTag,
        )
        assertEquals(R.string.herd_stage_name_shelved, RepoRow(session(), HerdStage.Shelved, null).stageTag)
    }
}
