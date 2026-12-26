import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

apply(from = "../../android-shared/host-web-assets.gradle")

val deviceWeb = layout.buildDirectory.dir("generated/deviceLibrary")
val stageDeviceLibrary by tasks.registering(Sync::class) {
    from("../../web") {
        include("local.html", "local.js", "device-library.js", "device-library.css", "library-engine.js", "library-wasm/**")
    }
    into(deviceWeb.map { it.dir("device-web") })
}
tasks.named("preBuild").configure { dependsOn(stageDeviceLibrary) }

android {
    sourceSets["main"].assets.srcDir(deviceWeb)
    sourceSets["main"].java.srcDir("../../android-shared/src/main/java")
    sourceSets["main"].jniLibs.srcDir("../../library-core/jni/build/android")
    namespace = "com.nerdflix.tv"
    compileSdk = 36
    defaultConfig {
        applicationId = "com.nerdflix.tv"
        minSdk = 26
        targetSdk = 36
        versionCode = 114
        versionName = "0.2.12"
    }
    // Production and isolated development builds share the embedded server.
    buildTypes.create("hostDebug") {
        initWith(buildTypes.getByName("debug"))
        applicationIdSuffix = ".host"
        versionNameSuffix = "-host"
        matchingFallbacks += "debug"
    }
    for (variant in listOf("release", "hostDebug")) {
        sourceSets[variant].apply {
            manifest.srcFile("../../android-shared/src/host/AndroidManifest.xml")
            java.srcDir("../../android-shared/src/host/java")
            jniLibs.srcDir("../../server-android/build/jni")
        }
    }

    // Signing config comes from keystore.properties (git-ignored, next to release.keystore); without it the release build is unsigned.
    val ks = rootProject.file("keystore.properties").takeIf { it.exists() }?.let { f -> Properties().apply { f.inputStream().use { load(it) } } }
    signingConfigs { if (ks != null) create("release") { storeFile = rootProject.file(ks["storeFile"] as String); storePassword = ks["storePassword"] as String; keyAlias = ks["keyAlias"] as String; keyPassword = ks["keyPassword"] as String } }
    buildTypes { release {
        if (ks != null) signingConfig = signingConfigs.getByName("release")
        isMinifyEnabled = true
        isShrinkResources = true
        proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    } }
    packaging { jniLibs { useLegacyPackaging = true } } // compressed: the embedded server is most of the download
    lint { checkReleaseBuilds = false } // ponytail: lint-vital needs a network fetch; run lint online when wanted
    sourceSets["main"].resources.srcDir("../../web/shared")
    sourceSets["test"].resources.srcDir("../../test-fixtures")
    buildFeatures { compose = true }
    compileOptions { isCoreLibraryDesugaringEnabled = true; sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.09.00"))
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.tv:tv-material:1.0.1")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.media3:media3-exoplayer:1.8.0")
    implementation("androidx.media3:media3-exoplayer-hls:1.8.0")
    implementation("androidx.media3:media3-datasource-okhttp:1.8.0")
    implementation("androidx.media3:media3-ui:1.8.0")
    add("hostDebugImplementation", "androidx.media3:media3-transformer:1.8.0")
    add("releaseImplementation", "androidx.media3:media3-transformer:1.8.0")
    add("hostDebugImplementation", "androidx.media3:media3-effect:1.8.0")
    add("releaseImplementation", "androidx.media3:media3-effect:1.8.0")
    implementation("com.google.android.gms:play-services-cast-framework:21.5.0")
    implementation("androidx.mediarouter:mediarouter:1.7.0")
    implementation("io.coil-kt:coil-compose:2.7.0")
    implementation("com.google.zxing:core:3.5.3") // QR code on the pairing screen
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("com.github.TeamNewPipe:NewPipeExtractor:v0.26.5") // YouTube search + stream URLs
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.5")
    testImplementation("junit:junit:4.13.2")
}
