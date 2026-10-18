package com.nerdflix.tv

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.FileProvider
import androidx.tv.material3.Button
import androidx.tv.material3.Text
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

@Serializable data class TvRelease(val versionCode: Long = 0, val versionName: String = "")

/** Self-update for the sideloaded APK: the server publishes the newest build; Android still asks the user to confirm the install. */
object Updater {
    private val json = Json { ignoreUnknownKeys = true }

    @Suppress("DEPRECATION")
    private fun installed(c: Context) = c.packageManager.getPackageInfo(c.packageName, 0).let { if (android.os.Build.VERSION.SDK_INT >= 28) it.longVersionCode else it.versionCode.toLong() }

    /** The published release when it is newer than this install, else null (also null when the server has none or is unreachable). */
    suspend fun available(c: Context): TvRelease? = withContext(Dispatchers.IO) {
        runCatching {
            val k = URL(Api.base + "/api/app/tv").openConnection() as HttpURLConnection
            k.connectTimeout = 5000; k.readTimeout = 8000; k.setRequestProperty("Authorization", "Bearer ${Api.token}")
            try { json.decodeFromString<TvRelease>(k.inputStream.bufferedReader().readText()).takeIf { it.versionCode > installed(c) } } finally { k.disconnect() }
        }.getOrNull()
    }

    /** Downloads the APK and opens the system installer. Returns an error text, or null when the installer was launched. */
    suspend fun install(c: Context): String? = withContext(Dispatchers.IO) {
        runCatching {
            if (!c.packageManager.canRequestPackageInstalls()) { // "install unknown apps" is off for this app: send the user to that screen once
                c.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${c.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                return@withContext "Allow installs from this app, then press Update again"
            }
            val dir = File(c.cacheDir, "updates").apply { mkdirs() }
            val f = File(dir, "tv.apk")
            val k = URL(Api.base + "/api/app/tv.apk").openConnection() as HttpURLConnection
            k.connectTimeout = 8000; k.readTimeout = 30000; k.setRequestProperty("Authorization", "Bearer ${Api.token}")
            try { k.inputStream.use { i -> f.outputStream().use { i.copyTo(it) } } } finally { k.disconnect() }
            val uri = FileProvider.getUriForFile(c, "${c.packageName}.files", f)
            c.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
            null
        }.getOrElse { it.message ?: "download failed" }
    }
}

@Composable
fun UpdateBanner() {
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val scope = rememberCoroutineScope()
    var rel by remember { mutableStateOf<TvRelease?>(null) }
    var note by remember { mutableStateOf("") }
    LaunchedEffect(Unit) { rel = Updater.available(ctx) }
    val r = rel ?: return
    Row(Modifier.padding(horizontal = 48.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(note.ifEmpty { "Update ${r.versionName} is available" }, fontSize = 16.sp)
        Button(onClick = { note = "Downloading…"; scope.launch { note = Updater.install(ctx) ?: "" } }) { Text("Update", fontSize = 14.sp) }
    }
}
