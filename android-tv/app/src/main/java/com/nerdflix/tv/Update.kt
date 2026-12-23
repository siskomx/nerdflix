package com.nerdflix.tv

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.FileProvider
import androidx.tv.material3.Text
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

@Serializable
internal data class TvRelease(val versionCode: Long = 0, val versionName: String = "") {
    val label: String get() = versionName.ifBlank { versionCode.toString() }
}

private class NoTvRelease : IOException()

/** The existing Nerdflix sideloaded TV channel. Android owns installer approval and signature verification. */
internal object Updater {
    private val json = Json { ignoreUnknownKeys = true }

    fun supported(context: Context) = context.packageName == "com.nerdflix.tv"

    @Suppress("DEPRECATION")
    private fun PackageInfo.code(): Long =
        if (Build.VERSION.SDK_INT >= 28) longVersionCode else versionCode.toLong()

    private fun connection(owner: Api.PlaybackOwner, path: String, readMs: Int): HttpURLConnection {
        val url = owner.connection?.url(path)?.toURL()
            ?: owner.origins.firstOrNull()?.let { URL(it + path) }
            ?: throw IOException("Pair a server to check for updates.")
        return (url.openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = false
            connectTimeout = 5_000
            readTimeout = readMs
            setRequestProperty("Authorization", "Bearer ${owner.credential}")
        }
    }

    suspend fun available(context: Context, owner: Api.PlaybackOwner): TvRelease? = withContext(Dispatchers.IO) {
        val connection = connection(owner, "/api/app/tv", 8_000)
        try {
            when (val status = connection.responseCode) {
                404 -> throw NoTvRelease()
                !in 200..299 -> throw IOException("Couldn't check for updates (HTTP $status).")
            }
            val release = connection.inputStream.bufferedReader().use { json.decodeFromString<TvRelease>(it.readText()) }
            if (release.versionCode <= 0) throw IOException("The TV update information is invalid.")
            release.takeIf { it.versionCode > context.packageManager.getPackageInfo(context.packageName, 0).code() }
        } finally {
            connection.disconnect()
        }
    }

    suspend fun install(context: Context, owner: Api.PlaybackOwner, release: TvRelease): String {
        check(supported(context))
        if (!context.packageManager.canRequestPackageInstalls()) {
            context.startActivity(
                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
            return "Allow installs from this app, then choose the update again."
        }
        val apk = withContext(Dispatchers.IO) {
            val directory = File(context.cacheDir, "updates").apply { mkdirs() }
            directory.listFiles()?.forEach { it.delete() } // earlier updates stay here after they install
            val file = File.createTempFile("tv-", ".apk", directory)
            try {
                val connection = connection(owner, "/api/app/tv.apk", 30_000)
                try {
                    connection.inputStream.use { input ->
                        file.outputStream().use { output ->
                            val buffer = ByteArray(64 * 1024)
                            while (true) {
                                ensureActive()
                                val count = input.read(buffer)
                                if (count < 0) break
                                output.write(buffer, 0, count)
                            }
                        }
                    }
                } finally {
                    connection.disconnect()
                }
                val archive = context.packageManager.getPackageArchiveInfo(file.path, 0)
                if (archive == null || archive.packageName != context.packageName || archive.code() < release.versionCode) {
                    throw IOException("The APK doesn't match the Nerdflix TV update.")
                }
                ensureActive()
                file
            } catch (error: Exception) {
                file.delete()
                throw error
            }
        }
        try {
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", apk)
            context.startActivity(
                Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        } catch (error: Exception) {
            apk.delete()
            throw error
        }
        return "Finish installing in Android's package installer."
    }
}

internal class TvUpdate(
    private val context: Context,
    private val owner: Api.PlaybackOwner,
    private val scope: CoroutineScope,
) {
    var release by mutableStateOf<TvRelease?>(null)
        private set
    var note by mutableStateOf("")
        private set
    var busy by mutableStateOf(false)
        private set

    fun check(manual: Boolean = true) {
        if (busy) return
        busy = true
        note = if (manual) "Checking for updates…" else ""
        release = null
        scope.launch {
            try {
                release = Updater.available(context, owner)
                if (manual && release == null) note = "You have the newest version that this server offers."
            } catch (error: CancellationException) {
                throw error
            } catch (_: NoTvRelease) {
                if (manual) note = "This server has no TV update published."
            } catch (_: Exception) {
                if (manual) note = "Couldn't check for updates. Check your server connection and try again."
            } finally {
                busy = false
            }
        }
    }

    fun install() {
        val candidate = release ?: return
        if (busy) return
        busy = true
        note = "Downloading update…"
        scope.launch {
            try {
                note = Updater.install(context, owner, candidate)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                note = error.message ?: "Couldn't install the TV update."
            } finally {
                busy = false
            }
        }
    }
}

@Composable
internal fun UpdateSettings(update: TvUpdate) {
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Button(onClick = { update.check() }) { Text("Check for update") }
        update.release?.let { release ->
            Button(onClick = update::install) { Text("Update to ${release.label}") }
        }
    }
    if (update.note.isNotEmpty()) Text(update.note)
    else if (update.busy) Text("Checking for updates…")
}

@Composable
internal fun UpdateBanner(update: TvUpdate) {
    val release = update.release ?: return
    Row(
        Modifier.padding(horizontal = 48.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(update.note.ifEmpty { "Update ${release.label} is available" }, fontSize = 16.sp)
        Button(onClick = update::install) { Text("Update", fontSize = 14.sp) }
    }
}
