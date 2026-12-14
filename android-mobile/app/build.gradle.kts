import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    sourceSets["main"].java.srcDir("../../android-shared/src/main/java")
    namespace = "com.nerdflix.mobile"
    compileSdk = 36
    defaultConfig {
        applicationId = "com.nerdflix.mobile"
        minSdk = 26
        targetSdk = 36
        versionCode = 5
        versionName = "0.5"
    }
    // Same signing setup as android-tv: keystore.properties (git-ignored); without it the release build is unsigned.
    val ks = rootProject.file("keystore.properties").takeIf { it.exists() }?.let { f -> Properties().apply { f.inputStream().use { load(it) } } }
    signingConfigs { if (ks != null) create("release") { storeFile = rootProject.file(ks["storeFile"] as String); storePassword = ks["storePassword"] as String; keyAlias = ks["keyAlias"] as String; keyPassword = ks["keyPassword"] as String } }
    buildTypes { release { if (ks != null) signingConfig = signingConfigs.getByName("release") } }
    lint { checkReleaseBuilds = false }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("androidx.activity:activity:1.10.1")
    implementation("androidx.core:core-ktx:1.16.0")
}
