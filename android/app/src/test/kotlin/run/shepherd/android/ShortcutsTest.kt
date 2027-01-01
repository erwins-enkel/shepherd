package run.shepherd.android

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import org.w3c.dom.Element

/** The app icon's menu, which Android reads from two files that have to agree (see `IOSQuickActionsTests.swift`). */
class ShortcutsTest {
    private fun elements(file: String, tag: String): List<Element> {
        val found = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File("src/$file")).getElementsByTagName(tag)
        return List(found.length) { found.item(it) as Element }
    }

    private fun Element.android(name: String) = getAttribute("android:$name")

    @Test
    fun `both builds declare every quick action, each for its own package`() {
        for ((build, id) in listOf("main" to "run.shepherd.android", "debug" to "run.shepherd.android.dev")) {
            val file = "$build/res/xml/shortcuts.xml"
            val intents = elements(file, "intent")
            assertEquals(QuickAction.entries.map { it.action }, intents.map { it.android("action") }, build)
            assertEquals(setOf(id to ShortcutActivity::class.java.name), intents.map { it.android("targetPackage") to it.android("targetClass") }.toSet())
            val labels = listOf("@string/native_ios_quick_action_dictate_task", "@string/native_ios_quick_action_new_task")
            assertEquals(labels, elements(file, "shortcut").map { it.android("shortcutShortLabel") })
        }
    }

    @Test
    fun `no other app can choose one`() {
        val activity = elements("main/AndroidManifest.xml", "activity").single { it.android("name") == ".ShortcutActivity" }
        assertEquals("false", activity.android("exported"))
        assertEquals("" to true, activity.android("taskAffinity") to activity.hasAttribute("android:taskAffinity"))
    }
}
