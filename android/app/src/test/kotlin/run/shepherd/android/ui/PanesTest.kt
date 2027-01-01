package run.shepherd.android.ui

import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PanesTest {
    @Test
    fun `tablets and unfolded foldables get two columns`() {
        assertTrue(Panes.two(DpSize(1280.dp, 800.dp)))
        assertTrue(Panes.two(DpSize(800.dp, 1280.dp)))
        assertTrue(Panes.two(DpSize(852.dp, 883.dp)))
        // The inner screen of a smaller foldable, either way round.
        assertTrue(Panes.two(DpSize(674.dp, 841.dp)))
    }

    @Test
    fun `phones get one, also on their side`() {
        assertFalse(Panes.two(DpSize(412.dp, 915.dp)))
        assertFalse(Panes.two(DpSize(915.dp, 412.dp)))
        assertFalse(Panes.two(DpSize(443.dp, 994.dp)))
    }

    @Test
    fun `a tablet sharing its screen with another app may get one`() = assertFalse(Panes.two(DpSize(420.dp, 800.dp)))

    @Test
    fun `the list takes its share within limits`() {
        assertEquals(300.dp, Panes.list(DpSize(600.dp, 800.dp)))
        assertEquals(340.dp, Panes.list(DpSize(850.dp, 800.dp)))
        assertEquals(400.dp, Panes.list(DpSize(1280.dp, 800.dp)))
    }
}
