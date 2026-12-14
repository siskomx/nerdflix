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
tasks.named("preBuild").configure { dependsOn(stageDeviceLibrary) }

android {
    sourceSets["main"].assets.srcDir(deviceWeb)
    sourceSets["main"].java.srcDir("../../android-shared/src/main/java")
    sourceSets["main"].jniLibs.srcDir("../../library-core/jni/build/android")
    namespace = "com.nerdflix.mobile"
    compileSdk = 36
    defaultConfig {
        applicationId = "com.nerdflix.mobile"
        minSdk = 26
        targetSdk = 36
        versionCode = 8
        versionName = "0.2.1"
    }
    // The isolated host variant uses the common manifest, web and JNI assets.
    buildTypes.create("hostDebug") {
        initWith(buildTypes.getByName("debug"))
        applicationIdSuffix = ".host"
        versionNameSuffix = "-host"
        matchingFallbacks += "debug"
    }
    sourceSets["hostDebug"].apply {
        manifest.srcFile("../../android-shared/src/host/AndroidManifest.xml")
        java.srcDir("../../android-shared/src/host/java")
        jniLibs.srcDir("../../server-android/build/jni")
    }

    // Same signing setup as android-tv: keystore.properties (git-ignored); without it the release build is unsigned.
    val ks = rootProject.file("keystore.properties").takeIf { it.exists() }?.let { f -> Properties().apply { f.inputStream().use { load(it) } } }
    signingConfigs { if (ks != null) create("release") { storeFile = rootProject.file(ks["storeFile"] as String); storePassword = ks["storePassword"] as String; keyAlias = ks["keyAlias"] as String; keyPassword = ks["keyPassword"] as String } }
    buildTypes { release { if (ks != null) signingConfig = signingConfigs.getByName("release") } }
    lint { checkReleaseBuilds = false }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
}


androidComponents {
    onVariants(selector().withBuildType("hostDebug")) { variant ->
        val serverJni = project.file("../../server-android/build/jni")
        val libraryJni = project.file("../../library-core/jni/build/android")
        val abis = listOf("arm64-v8a", "x86_64", "armeabi-v7a", "x86")
        val staged = abis.take(2).filter { abi ->
            serverJni.resolve("$abi/libnerdflix_server_android.so").isFile
        }
        variant.packaging.jniLibs.excludes.addAll((abis - staged.toSet()).map { abi -> "**/$abi/*.so" })
        tasks.matching { it.name == "mergeHostDebugJniLibFolders" }.configureEach {
            doFirst {
                check(staged.isNotEmpty()) {
                    "Run server-android/prepare.ps1 before assembling the host APK."
                }
                check(staged.all { libraryJni.resolve("$it/libnerdflix_library_jni.so").isFile }) {
                    "Run server-android/prepare.ps1 for each staged ABI to build the matching library JNI."
                }
            }
        }
    }
}

dependencies {
    add("hostDebugImplementation", "com.google.zxing:core:3.5.3")
    add("hostDebugImplementation", "androidx.media3:media3-transformer:1.8.0")
    add("hostDebugImplementation", "androidx.media3:media3-effect:1.8.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("androidx.activity:activity:1.10.1")
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.webkit:webkit:1.12.1")
}
