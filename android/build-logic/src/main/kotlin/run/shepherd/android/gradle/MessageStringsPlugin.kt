package run.shepherd.android.gradle

import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.Plugin
import org.gradle.api.Project
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.file.RegularFileProperty
import org.gradle.api.tasks.CacheableTask
import org.gradle.api.tasks.InputFile
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction

/** Makes [GenerateStringsTask] available to the app's build script. */
class MessageStringsPlugin : Plugin<Project> {
    override fun apply(project: Project) = Unit
}

/** Writes `values/strings.xml` and `values-de/strings.xml` from the web message catalogs. */
@CacheableTask
abstract class GenerateStringsTask : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val english: RegularFileProperty

    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val german: RegularFileProperty

    @get:OutputDirectory abstract val outputDir: DirectoryProperty

    @TaskAction
    fun generate() {
        val en = MessageCatalog.parse(english.get().asFile.readText())
        val de = MessageCatalog.parse(german.get().asFile.readText())
        val problems = MessageCatalog.problems(en, de)
        if (problems.isNotEmpty()) {
            throw GradleException("ui/messages cannot become Android strings:\n" + problems.joinToString("\n") { "  $it" })
        }
        for ((folder, catalog) in listOf("values" to en, "values-de" to de)) {
            val file = outputDir.get().dir(folder).file("strings.xml").asFile
            file.parentFile.mkdirs()
            file.writeText(MessageCatalog.render(catalog, en))
        }
    }
}
