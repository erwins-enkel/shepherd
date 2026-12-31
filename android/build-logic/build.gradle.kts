plugins {
    `kotlin-dsl`
}

kotlin {
    jvmToolchain(21)
}

gradlePlugin {
    plugins.create("messageStrings") {
        id = "run.shepherd.message-strings"
        implementationClass = "run.shepherd.android.gradle.MessageStringsPlugin"
    }
}

dependencies {
    testImplementation(kotlin("test-junit"))
}
