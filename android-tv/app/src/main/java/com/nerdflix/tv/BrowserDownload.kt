package com.nerdflix.tv

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.WebView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.tv.material3.Text
import com.nerdflix.host.browserAddress
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.text.NumberFormat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.launch
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

internal class BrowserDownload(
    view: WebView,
    rawUrl: String,
    val userAgent: String?,
    disposition: String?,
    mime: String?,
    val length: Long,
) {
    val url = browserAddress(rawUrl)?.toHttpUrlOrNull()
    private val page = view.url?.let { browserAddress(it)?.toHttpUrlOrNull() }
    private val cookies = if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
        WebViewCompat.getProfile(view).cookieManager
    } else {
        CookieManager.getInstance()
    }
    val mimeType = mime?.substringBefore(';')?.trim()
        ?.takeIf { it.matches(Regex("[A-Za-z0-9!#&^_.+-]+/[A-Za-z0-9!#&^_.+-]+")) }
        ?: "application/octet-stream"
    val name = URLUtil.guessFileName(rawUrl, disposition, mimeType)
        .replace(Regex("""[\\/:*?"<>|\p{Cntrl}]"""), "_").trim().trim('.')
        .take(160).ifBlank { "download" }

    fun headers(request: Request): Request {
        val target = request.url
        return request.newBuilder().apply {
            removeHeader("Cookie")
            removeHeader("Referer")
            if (url?.sameOrigin(target) == true) {
                cookies.getCookie(target.toString())?.let { header("Cookie", it) }
            }
            page?.let {
                if (!it.isHttps || target.isHttps) {
                    val referer = it.newBuilder().fragment(null).apply {
                        if (!it.sameOrigin(target)) encodedPath("/").query(null)
                    }.build()
                    header("Referer", referer.toString())
                }
            }
        }.build()
    }

    private fun HttpUrl.sameOrigin(other: HttpUrl) = scheme == other.scheme && host == other.host && port == other.port
}

private sealed interface DownloadDestination {
    val label: String

    data object Downloads : DownloadDestination {
        override val label = if (Build.VERSION.SDK_INT >= 29) "Downloads" else "Nerdflix app downloads"
    }

    data class Folder(val tree: Uri) : DownloadDestination {
        override val label: String get() = DocumentsContract.getTreeDocumentId(tree).replaceFirst(':', '/').trimEnd('/')
    }
}

private class DownloadFile(
    val name: String,
    val stream: () -> OutputStream,
    val finish: () -> Unit,
    val delete: () -> Unit,
)

private fun DownloadDestination.create(context: Context, download: BrowserDownload): DownloadFile {
    val resolver = context.contentResolver
    if (this == DownloadDestination.Downloads && Build.VERSION.SDK_INT < 29) {
        val directory = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
            ?: throw IOException("Nerdflix app downloads are unavailable.")
        val extension = download.name.substringAfterLast('.', "").takeIf(String::isNotEmpty)?.let { ".$it" }.orEmpty()
        val stem = download.name.removeSuffix(extension)
        var file = File(directory, download.name)
        var index = 1
        while (!file.createNewFile()) file = File(directory, "$stem (${index++})$extension")
        return DownloadFile(file.name, { file.outputStream() }, {}, { file.delete() })
    }
    val uri = when (this) {
        is DownloadDestination.Folder -> {
            val parent = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
            DocumentsContract.createDocument(resolver, parent, download.mimeType, download.name)
        }
        DownloadDestination.Downloads -> {
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, download.name)
                put(MediaStore.MediaColumns.MIME_TYPE, download.mimeType)
                put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        }
    } ?: throw IOException("Couldn't create the file in $label.")
    return DownloadFile(
        name = runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                if (it.moveToFirst()) it.getString(0) else null
            }
        }.getOrNull() ?: download.name,
        stream = { resolver.openOutputStream(uri) ?: throw IOException("Couldn't write to $label.") },
        finish = {
            if (this == DownloadDestination.Downloads) {
                val values = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
                if (resolver.update(uri, values, null, null) == 0) throw IOException("Couldn't finish saving the file.")
            }
        },
        delete = {
            if (this is DownloadDestination.Folder) DocumentsContract.deleteDocument(resolver, uri)
            else resolver.delete(uri, null, null)
        },
    )
}

private data class DownloadProgress(val bytes: Long, val total: Long, val savedName: String? = null)

private val downloadClient = OkHttpClient.Builder().addNetworkInterceptor { chain ->
    val request = chain.request()
    chain.proceed(request.tag(BrowserDownload::class.java)?.headers(request) ?: request)
}.build()

private fun BrowserDownload.transfer(context: Context, destination: DownloadDestination) = callbackFlow<DownloadProgress> {
    val request = Request.Builder().url(checkNotNull(url)).tag(BrowserDownload::class.java, this@transfer).apply {
        userAgent?.takeIf(String::isNotBlank)?.let { header("User-Agent", it) }
    }.build()
    val call = downloadClient.newCall(request)
    call.enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) { close(e) }

        override fun onResponse(call: Call, response: Response) {
            try {
                response.use {
                    if (!it.isSuccessful) throw IOException("The website returned HTTP ${it.code}.")
                    val body = it.body ?: throw IOException("The website returned an empty response.")
                    if (call.isCanceled()) return
                    val file = destination.create(context, this@transfer)
                    try {
                        val total = body.contentLength()
                        var bytes = 0L
                        var updated = SystemClock.elapsedRealtime()
                        trySend(DownloadProgress(bytes, total))
                        body.byteStream().use { input ->
                            file.stream().use { output ->
                                val buffer = ByteArray(64 * 1024)
                                while (!call.isCanceled()) {
                                    val count = input.read(buffer)
                                    if (count < 0) break
                                    output.write(buffer, 0, count)
                                    bytes += count
                                    val now = SystemClock.elapsedRealtime()
                                    if (now - updated >= 250) {
                                        trySend(DownloadProgress(bytes, total))
                                        updated = now
                                    }
                                }
                            }
                        }
                        if (call.isCanceled()) throw CancellationException()
                        if (total >= 0 && bytes != total) throw IOException("The download ended early.")
                        file.finish()
                        trySend(DownloadProgress(bytes, total, file.name))
                    } catch (error: Exception) {
                        runCatching { file.delete() }
                        throw error
                    }
                }
                close()
            } catch (error: Exception) {
                close(error)
            }
        }
    })
    awaitClose { call.cancel() }
}.buffer(Channel.CONFLATED)

@Composable
internal fun BrowserDownloadDialog(download: BrowserDownload, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    val cancelFocus = remember { FocusRequester() }
    var destination by remember { mutableStateOf<DownloadDestination>(DownloadDestination.Downloads) }
    var job by remember { mutableStateOf<Job?>(null) }
    var running by remember { mutableStateOf(false) }
    var progress by remember { mutableStateOf<DownloadProgress?>(null) }
    var note by remember { mutableStateOf("") }
    val canSave = download.url != null
    val saved = progress?.savedName
    val folderPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { tree ->
        if (tree != null) {
            destination = DownloadDestination.Folder(tree)
            note = ""
        }
    }
    fun cancel() {
        job?.cancel()
        progress = null
        note = "Download cancelled."
    }
    fun start() {
        val target = destination
        running = true
        progress = DownloadProgress(0, download.length)
        note = ""
        job = scope.launch {
            try {
                download.transfer(context.applicationContext, target).collect { progress = it }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                progress = null
                note = error.message ?: "Couldn't save the download."
            } finally {
                running = false
            }
        }
    }
    Dialog(onDismissRequest = { if (running) cancel() else onDismiss() }) {
        LaunchedEffect(running, saved) {
            (if (running || saved != null || !canSave) cancelFocus else focus).requestFocus()
        }
        Column(
            Modifier.width(460.dp).background(Color(0xFF191919), RoundedCornerShape(12.dp)).padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("Download", fontSize = 22.sp)
            Text(download.name, maxLines = 2, overflow = TextOverflow.Ellipsis)
            download.url?.host?.let { Text(it, color = Color.LightGray) }
            when {
                !canSave -> Text("This page didn't provide a direct HTTP or HTTPS download.")
                saved != null -> Text("Saved $saved to ${destination.label}.")
                else -> Text("Save to ${destination.label}", maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            if (running) {
                progress?.let {
                    val bytes = NumberFormat.getIntegerInstance().format(it.bytes)
                    val percent = if (it.total > 0) "  ·  ${(100.0 * it.bytes / it.total).toInt().coerceAtMost(100)}%" else ""
                    Text("Downloading… $bytes bytes$percent")
                }
            }
            if (note.isNotEmpty()) Text(note)
            if (canSave && !running && saved == null) {
                Button(onClick = ::start, modifier = Modifier.fillMaxWidth().focusRequester(focus)) { Text("Save file") }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = {
                        try {
                            folderPicker.launch(null)
                        } catch (_: android.content.ActivityNotFoundException) {
                            note = "This TV has no folder picker."
                        }
                    }) { Text("Choose folder or USB") }
                    if (destination is DownloadDestination.Folder) {
                        Button(onClick = { destination = DownloadDestination.Downloads; note = "" }) { Text("Use Downloads") }
                    }
                }
            }
            Button(
                onClick = { if (running) cancel() else onDismiss() },
                modifier = Modifier.fillMaxWidth().focusRequester(cancelFocus),
            ) { Text(if (running) "Cancel download" else "Close") }
        }
    }
}
