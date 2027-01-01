package run.shepherd.android.herd

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import run.shepherd.android.R
import run.shepherd.android.api.models.Session

/** `testGoalChipNamesConditionAndWhatGoDoes` from `IOSPlanTests.swift`. */
class GoalChipTest {
    private val planning = session().copy(planPhase = Session.PlanPhase.planning, goalCondition = " tests pass ")

    @Test
    fun `a goal names its condition and what Go does`() {
        val held = GoalChip.of(planning.copy(goalState = Session.GoalState.held))!!
        assertEquals(words(R.string.goalchip_label_held), held.label)
        assertEquals(words(R.string.goalchip_aria_held, "tests pass"), held.description)
        assertEquals(words(R.string.goalchip_tip_on_go_body), held.explanation.sections.last().text)
        val active = GoalChip.of(planning.copy(goalState = Session.GoalState.active, planPhase = null))!!
        assertEquals(words(R.string.goalchip_label), active.label)
        assertEquals(words(R.string.goalchip_tip_what_it_does_body), active.explanation.sections.last().text)
    }

    @Test
    fun `a leftover and a blank goal aren't shown`() {
        assertNull(GoalChip.of(planning.copy(goalState = Session.GoalState.held, planPhase = null)))
        assertNull(GoalChip.of(planning.copy(goalState = Session.GoalState.active, goalCondition = " ")))
        assertNull(GoalChip.of(planning.copy(goalState = null)))
        assertNull(GoalChip.of(session()))
    }
}
