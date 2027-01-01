package run.shepherd.android.commands

import kotlin.test.Test
import kotlin.test.assertEquals

/** The pull cases of `IOSCommandBarTests.swift`. */
class CommandPullTest {
    @Test
    fun `the distance decides what letting go does`() {
        for (distance in listOf(-20f, 0f, 8f, 63.99f)) assertEquals(PullStage.Idle, PullStage.of(distance))
        for (distance in listOf(64f, 100f, 143.99f)) assertEquals(PullStage.Search, PullStage.of(distance))
        for (distance in listOf(144f, 200f)) assertEquals(PullStage.Reload, PullStage.of(distance))
    }

    @Test
    fun `the farthest point counts, and only under a finger`() {
        assertEquals(PullStage.Idle, CommandPull().to(200f).stage)
        assertEquals(PullStage.Search, CommandPull().begin().to(70f).to(12f).stage)
        assertEquals(PullStage.Reload, CommandPull().begin().to(150f).to(30f).stage)
        assertEquals(PullStage.Idle, CommandPull().begin().to(150f).begin().stage, "each pull starts over")
    }
}
