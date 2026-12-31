import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.openapitools.generator.gradle.plugin.tasks.ValidateTask

plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.openapi.generator)
}

val contracts = rootDir.resolve("../contracts")

kotlin {
    jvmToolchain(21)
    compilerOptions.jvmTarget.set(JvmTarget.JVM_17)
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

openApiGenerate {
    generatorName.set("kotlin")
    library.set("jvm-retrofit2")
    inputSpec.set(contracts.resolve("openapi.kotlin.yaml"))
    outputDir.set(layout.buildDirectory.dir("openapi"))
    packageName.set("run.shepherd.android.api")
    // The generator's defaults are Int, which overflows on millisecond timestamps, and BigDecimal,
    // which kotlinx.serialization cannot encode.
    typeMappings.set(
        mapOf(
            "integer" to "kotlin.Long",
            "number" to "kotlin.Double",
            "decimal" to "kotlin.Double",
            "AnyType" to "JsonElement",
            "object" to "JsonElement",
        ),
    )
    importMappings.set(mapOf("JsonElement" to "kotlinx.serialization.json.JsonElement"))
    additionalProperties.set(
        mapOf(
            "serializationLibrary" to "kotlinx_serialization",
            "useCoroutines" to "true",
            "enumUnknownDefaultCase" to "true",
            "dateLibrary" to "string",
        ),
    )
    // Multipart bodies are models too; the generator skips them by default.
    globalProperties.set(mapOf("skipFormModel" to "false"))
    generateApiTests.set(false)
    generateModelTests.set(false)
    generateApiDocumentation.set(false)
    generateModelDocumentation.set(false)
    cleanupOutput.set(true)
}

kotlin.sourceSets.main {
    kotlin.srcDir(tasks.openApiGenerate.map { layout.buildDirectory.dir("openapi/src/main/kotlin") })
}

openApiValidate {
    inputSpec.set(contracts.resolve("openapi.kotlin.yaml"))
}

val validateTruth by tasks.registering(ValidateTask::class) {
    description = "Validates contracts/openapi.yaml, the file every client is derived from."
    group = "verification"
    inputSpec.set(contracts.resolve("openapi.yaml"))
}

tasks.register("validateContract") {
    description = "Runs OpenAPI Generator's validation over the contract and the Kotlin derivation."
    group = "verification"
    dependsOn(validateTruth, tasks.openApiValidate)
}

dependencies {
    api(libs.okhttp)
    api(libs.retrofit)
    api(libs.serialization.json)
    implementation(libs.retrofit.kotlinx.serialization)
    // Only the generated ApiClient uses these two.
    implementation(libs.retrofit.scalars)
    implementation(libs.okhttp.logging)

    testImplementation(libs.kotlin.test.junit)
    testImplementation(libs.coroutines.test)
    testImplementation(libs.mockwebserver)
}
