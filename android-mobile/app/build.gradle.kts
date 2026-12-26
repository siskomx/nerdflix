import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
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

// Reuse the signed-in player adapter from the Windows browser.
val browserAssets = layout.buildDirectory.dir("generated/browserActions")
val stageBrowserActions by tasks.registering(Sync::class) {
    from("../../desktop/profile-bookmarks.js")
    into(browserAssets)
}
tasks.named("preBuild").configure { dependsOn(stageDeviceLibrary, stageBrowserActions) }

android {
    sourceSets["main"].assets.srcDir(deviceWeb)
    sourceSets["main"].assets.srcDir(browserAssets)
    sourceSets["main"].java.srcDir("../../android-shared/src/main/java")
    sourceSets["main"].jniLibs.srcDir("../../library-core/jni/build/android")
    namespace = "com.nerdflix.mobile"
    compileSdk = 36
    defaultConfig {
        applicationId = "com.nerdflix.mobile"
        minSdk = 26
        targetSdk = 36
        versionCode = 19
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

    // Same signing setup as android-tv: keystore.properties (git-ignored); without it the release build is unsigned.
    val ks = rootProject.file("keystore.properties").takeIf { it.exists() }?.let { f -> Properties().apply { f.inputStream().use { load(it) } } }
    signingConfigs { if (ks != null) create("release") { storeFile = rootProject.file(ks["storeFile"] as String); storePassword = ks["storePassword"] as String; keyAlias = ks["keyAlias"] as String; keyPassword = ks["keyPassword"] as String } }
    buildTypes { release { if (ks != null) signingConfig = signingConfigs.getByName("release") } }
    packaging { jniLibs { useLegacyPackaging = true } } // compressed: the embedded server is most of the download
    lint { checkReleaseBuilds = false }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    add("hostDebugImplementation", "com.google.zxing:core:3.5.3")
    add("releaseImplementation", "com.google.zxing:core:3.5.3")
    add("hostDebugImplementation", "androidx.media3:media3-transformer:1.8.0")
    add("releaseImplementation", "androidx.media3:media3-transformer:1.8.0")
    add("hostDebugImplementation", "androidx.media3:media3-effect:1.8.0")
    add("releaseImplementation", "androidx.media3:media3-effect:1.8.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("androidx.activity:activity:1.10.1")
    implementation("androidx.fragment:fragment:1.8.6") // lint: registerForActivityResult needs Fragment 1.3+
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("com.google.android.gms:play-services-cast-framework:21.5.0")
    implementation("androidx.mediarouter:mediarouter:1.7.0")
}
