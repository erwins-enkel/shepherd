import run.shepherd.android.gradle.GenerateStringsTask

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    id("run.shepherd.message-strings")
}

android {
    namespace = "run.shepherd.android"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = "run.shepherd.android"
        minSdk = 29
        // 37 blocks the local network until the operator grants ACCESS_LOCAL_NETWORK, so a server at a
        // LAN address would look unreachable. Raise this together with asking for that permission.
        targetSdk = 36
        // The Play workflow sets both. scripts/android-play.ts reads the commit back from the version name.
        versionCode = providers.gradleProperty("buildNumber").orNull?.toInt() ?: 1
        versionName = "0.1.0" + providers.gradleProperty("buildCommit").orNull?.let { "+$it" }.orEmpty()
    }

    // The upload key is never in the repository. Without it the release stays unsigned; see PLAYSTORE.md.
    val uploadKey =
        providers.environmentVariable("PLAY_UPLOAD_KEYSTORE_FILE").orNull?.let { path ->
            signingConfigs.create("upload") {
                storeFile = file(path)
                storePassword = providers.environmentVariable("PLAY_UPLOAD_KEYSTORE_PASSWORD").get()
                keyAlias = "upload"
                keyPassword = storePassword
            }
        }

    buildTypes {
        release {
            signingConfig = uploadKey
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
        // Installs next to the version from Google Play, as "Shepherd Dev" (src/debug/AndroidManifest.xml).
        debug { applicationIdSuffix = ".dev" }
    }

    buildFeatures.compose = true

    lint {
        // The whole web catalog is generated into the app, so most strings are unused by design.
        disable += "UnusedResources"
    }
}

kotlin {
    jvmToolchain(21)
}

val messages = rootDir.resolve("../ui/messages")
val generateStrings by tasks.registering(GenerateStringsTask::class) {
    description = "Generates the string resources from ui/messages."
    english.set(messages.resolve("en.json"))
    german.set(messages.resolve("de.json"))
}

androidComponents.onVariants { variant ->
    variant.sources.res?.addGeneratedSourceDirectory(generateStrings, GenerateStringsTask::outputDir)
}

tasks.withType<Test>().configureEach {
    // PaletteTest compares the theme with the design tokens.
    val design = rootDir.resolve("../DESIGN.json")
    inputs.files(design, rootDir.resolve("../DESIGN.md")).withPathSensitivity(PathSensitivity.NONE)
    systemProperty("shepherd.design", design.path)
    // HoldsTest compares the classes of holds with the web app's.
    val lib = rootDir.resolve("../ui/src/lib")
    inputs.files(lib.resolve("hold.ts"), lib.resolve("auto-merge-banner.ts")).withPathSensitivity(PathSensitivity.NONE)
    systemProperty("shepherd.ui.lib", lib.path)
}

// The push connector asks for the server edition of Tink; Android has its own.
configurations.configureEach {
    resolutionStrategy.dependencySubstitution {
        substitute(module("com.google.crypto.tink:tink")).using(module(libs.tink.android.get().toString()))
    }
}

dependencies {
    implementation(project(":client"))
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.material3)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.camera.camera2)
    implementation(libs.androidx.camera.compose)
    implementation(libs.androidx.camera.lifecycle)
    implementation(libs.androidx.exifinterface)
    implementation(libs.androidx.lifecycle.process)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.commonmark)
    implementation(libs.commonmark.autolink)
    implementation(libs.commonmark.strikethrough)
    implementation(libs.commonmark.tables)
    implementation(libs.coroutines.android)
    implementation(libs.play.update)
    implementation(libs.push.connector)
    implementation(libs.push.google)
    implementation(libs.zxing.core)

    testImplementation(libs.kotlin.test.junit)
    testImplementation(libs.coroutines.test)
    testImplementation(libs.mockwebserver)
}
