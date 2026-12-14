package com.nerdflix.host

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.view.View
import android.view.ViewGroup
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.lifecycleScope
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import java.io.FilterInputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

private const val LOCAL_ORIGIN = "https://appassets.androidplatform.net"
private const val LOCAL_PAGE = "$LOCAL_ORIGIN/device/local.html"

/** This WebView loads packaged code only. The paired player and external browser have separate views. */
class DeviceLibraryActivity : ComponentActivity() {
    private val requests = Mutex()
    private val saved by lazy { getSharedPreferences("device-folders", MODE_PRIVATE) }
    private var replyForFolder: ((Result<JSONObject>) -> Unit)? = null
    private lateinit var page: WebView
    private lateinit var root: FrameLayout
    private var full: View? = null
    private var fullCallback: WebChromeClient.CustomViewCallback? = null

    private data class Folder(val id: String, val uri: Uri, val label: String)
    private data class File(val id: String, val folder: String, val uri: Uri, val name: String, val mime: String, val size: Long)
    @Volatile private var files: Map<String, File> = emptyMap()
    private var indexed = false

    private val picker = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        val reply = replyForFolder
        replyForFolder = null
        if (uri == null) {
            reply?.invoke(Result.success(JSONObject()))
            return@registerForActivityResult
        }
        lifecycleScope.launch {
            val result = runCatching {
                mutate {
                    resolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    val folder = folders().firstOrNull { it.uri == uri } ?: Folder(UUID.randomUUID().toString(), uri, folderName(uri))
                    if (!saved.edit().putString(folder.id, uri.toString()).commit()) error("Couldn't save the folder grant.")
                    scan(folder.id)
                    JSONObject().put("id", folder.id)
                }
            }
            reply?.invoke(result)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            setContentView(android.widget.TextView(this).apply { text = "Update Android System WebView to open device folders." })
            return
        }
        root = FrameLayout(this)
        val assets = WebViewAssetLoader.Builder().addPathHandler("/device/", WebViewAssetLoader.PathHandler { name ->
            if (name.split('/').any { it.isEmpty() || it == "." || it == ".." }) return@PathHandler null
            try {
                val mime = when (name.substringAfterLast('.')) {
                    "html" -> "text/html"
                    "js" -> "text/javascript"
                    "css" -> "text/css"
                    "wasm" -> "application/wasm"
                    else -> return@PathHandler null
                }
                WebResourceResponse(mime, null, this@DeviceLibraryActivity.assets.open("device-web/$name"))
            } catch (_: java.io.IOException) { null }
        }).build()
        page = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                    request.url.toString() != LOCAL_PAGE
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                    val url = request.url
                    if (url.scheme == "https" && url.port == -1 && url.host in setOf("api.themoviedb.org", "image.tmdb.org")) return null
                    if (url.scheme != "https" || url.host != "appassets.androidplatform.net" || url.port != -1) return denied()
                    val path = url.path.orEmpty()
                    if (path.startsWith("/media/")) return media(request, path.removePrefix("/media/"))
                    return assets.shouldInterceptRequest(url) ?: denied(404)
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                    if (full != null) { callback.onCustomViewHidden(); return }
                    full = view
                    fullCallback = callback
                    view.keepScreenOn = true
                    systemBars(false)
                    root.addView(view, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                }
                override fun onHideCustomView() { exitFullscreen() }
            }
        }
        WebViewCompat.addWebMessageListener(page, "NerdflixDevice", setOf(LOCAL_ORIGIN)) { view, msg, origin, mainFrame, proxy ->
            if (!mainFrame || origin.toString() != LOCAL_ORIGIN || view.url != LOCAL_PAGE) return@addWebMessageListener
            val body = runCatching { JSONObject(msg.data ?: "") }.getOrNull() ?: return@addWebMessageListener
            val id = body.optLong("id")
            val args = body.optJSONObject("args") ?: JSONObject()
            val send: (Result<Any>) -> Unit = { result ->
                if (!isFinishing && view.url == LOCAL_PAGE) {
                    val response = JSONObject().put("id", id)
                    result.fold({ response.put("value", it) }, { response.put("error", it.message ?: "Device request failed.") })
                    proxy.postMessage(response.toString())
                }
            }
            if (body.optString("method") == "add") {
                if (replyForFolder != null) send(Result.failure(IllegalStateException("Folder selection is already open.")))
                else {
                    replyForFolder = { send(it) }
                    try { picker.launch(null) } catch (error: Exception) { replyForFolder = null; send(Result.failure(error)) }
                }
                return@addWebMessageListener
            }
            lifecycleScope.launch {
                try {
                    val result = mutate { call(body.optString("method"), args) }
                    send(Result.success(result))
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) { send(Result.failure(error)) }
            }
        }
        val back = object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (full != null) {
                    exitFullscreen()
                    return
                }
                // Step out of the open item before leaving the device library.
                page.evaluateJavascript(
                    "document.dispatchEvent(new Event('nerdflix-device-back', {cancelable:true}))"
                ) { unhandled -> if (unhandled != "false" && !isFinishing) finish() }
            }
        }
        onBackPressedDispatcher.addCallback(this, back)
        root.addView(page, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        setContentView(root)
        page.loadUrl(LOCAL_PAGE)
    }

    private fun systemBars(show: Boolean) {
        val bars = androidx.core.view.WindowCompat.getInsetsController(window, window.decorView)
        bars.systemBarsBehavior = androidx.core.view.WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (show) bars.show(androidx.core.view.WindowInsetsCompat.Type.systemBars())
        else bars.hide(androidx.core.view.WindowInsetsCompat.Type.systemBars())
    }

    // The phone app's foreground service, started by name: this file is shared with TV, which has none (the start is then a no-op).
    private fun keepAlive() = Intent().setClassName(this, "com.nerdflix.mobile.KeepAlive")

    override fun onPause() {
        super.onPause()
        if (::page.isInitialized) page.evaluateJavascript("[...document.querySelectorAll('audio,video')].some(m=>!m.paused)") { playing ->
            if (playing == "true") runCatching { startForegroundService(keepAlive()) }
        }
    }

    override fun onResume() {
        super.onResume()
        runCatching { stopService(keepAlive()) }
    }

    private fun exitFullscreen() {
        if (full != null) systemBars(true)
        full?.let(root::removeView)
        full = null
        val callback = fullCallback
        fullCallback = null
        callback?.onCustomViewHidden()
    }

    override fun onDestroy() {
        runCatching { stopService(keepAlive()) }
        if (::page.isInitialized) {
            exitFullscreen()
            root.removeView(page)
            page.destroy()
        }
        super.onDestroy()
    }

    private fun resolver() = contentResolver
    private suspend fun <T> mutate(block: suspend () -> T): T =
        withContext(Dispatchers.IO) { requests.withLock { block() } }

    private fun folderName(uri: Uri): String {
        val root = DocumentsContract.buildDocumentUriUsingTree(uri, DocumentsContract.getTreeDocumentId(uri))
        return resolver().query(root, arrayOf(Document.COLUMN_DISPLAY_NAME), null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
        } ?: "Media folder"
    }

    private fun folders(): List<Folder> {
        val grants = resolver().persistedUriPermissions.filter { it.isReadPermission }.map { it.uri }.toSet()
        return saved.all.mapNotNull { (id, value) ->
            val uri = (value as? String)?.let(Uri::parse)?.takeIf { it in grants } ?: return@mapNotNull null
            Folder(id, uri, runCatching { folderName(uri) }.getOrDefault("Media folder"))
        }.sortedBy { it.label.lowercase() }
    }

    private suspend fun call(method: String, args: JSONObject): Any = when (method) {
        "list" -> JSONArray(folders().map { JSONObject().put("id", it.id).put("label", it.label) })
        "scan" -> scan(args.optString("folder"))
        "items" -> {
            if (!indexed) scan("")
            val folder = args.optString("folder")
            JSONArray(files.values.filter { folder.isEmpty() || it.folder == folder }
                .map { JSONObject().put("id", it.id).put("name", it.name) })
        }
        "remove" -> {
            val folder = folders().firstOrNull { it.id == args.optString("folder") } ?: error("Folder is unavailable.")
            if (!saved.edit().remove(folder.id).commit()) error("Couldn't remove the folder grant.")
            files = files.filterValues { file -> file.folder != folder.id }
            runCatching { resolver().releasePersistableUriPermission(folder.uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
            JSONObject().put("ok", true)
        }
        "url" -> {
            val file = files[args.optString("id")] ?: error("File is unavailable.")
            "$LOCAL_ORIGIN/media/${file.id}"
        }
        "batch" -> {
            check(LibraryNative.available()) { "The Rust device library is unavailable." }
            JSONObject(LibraryNative.batch(args.getJSONObject("request").toString()) ?: error("Device rules unavailable."))
        }
        else -> error("Unsupported device operation.")
    }

    private suspend fun scan(id: String): JSONObject {
        val roots = folders().filter { id.isEmpty() || it.id == id }
        val next = if (id.isEmpty()) linkedMapOf() else files.filterValues { it.folder != id }.toMutableMap()
        val projection = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE)
        var count = 0
        for (folder in roots) {
            val queue = ArrayDeque<Pair<String, Int>>()
            val seen = mutableSetOf<String>()
            queue.add(DocumentsContract.getTreeDocumentId(folder.uri) to 0)
            while (queue.isNotEmpty() && next.size < 20_000 && seen.size < 20_000) {
                kotlin.coroutines.coroutineContext.ensureActive()
                val (directory, depth) = queue.removeFirst()
                if (!seen.add(directory)) continue
                val children = DocumentsContract.buildChildDocumentsUriUsingTree(folder.uri, directory)
                resolver().query(children, projection, null, null, null)?.use { cursor ->
                    while (cursor.moveToNext() && next.size < 20_000) {
                        val key = cursor.getString(0)
                        val mime = cursor.getString(2) ?: "application/octet-stream"
                        if (mime == Document.MIME_TYPE_DIR) {
                            if (depth < 25) queue.add(key to (depth + 1))
                        } else {
                            val name = cursor.getString(1) ?: continue
                            val uri = DocumentsContract.buildDocumentUriUsingTree(folder.uri, key)
                            val handle = MessageDigest.getInstance("SHA-256").digest("${folder.id}:$key".toByteArray())
                                .joinToString("") { "%02x".format(it) }
                            next[handle] = File(handle, folder.id, uri, name, mime, cursor.getLong(3))
                            count++
                        }
                    }
                }
            }
        }
        files = next
        if (id.isEmpty()) indexed = true
        return JSONObject().put("files", count)
    }

    private fun denied(status: Int = 403): WebResourceResponse = WebResourceResponse("text/plain", "UTF-8", status,
        if (status == 404) "Not Found" else "Forbidden", emptyMap(), ByteArrayInputStream(byteArrayOf()))

    private fun media(request: WebResourceRequest, id: String): WebResourceResponse {
        if (request.method !in setOf("GET", "HEAD")) return denied()
        val file = files[id] ?: return denied(404)
        val mime = file.mime.takeIf { it.startsWith("video/") || it.startsWith("audio/") || it.startsWith("image/") }
            ?: return denied()
        val range = request.requestHeaders.entries.firstOrNull { it.key.equals("range", true) }?.value
        return try {
            val stream = resolver().openAssetFileDescriptor(file.uri, "r") ?: return denied(404)
            val size = stream.length.takeIf { it >= 0 } ?: file.size
            val part = byteRange(range, size)
            if (range != null && part == null) {
                stream.close()
                return WebResourceResponse(mime, null, 416, "Range Not Satisfiable",
                    mapOf("Content-Range" to "bytes */$size"), ByteArrayInputStream(byteArrayOf()))
            }
            val input = if (request.method == "HEAD") {
                stream.close()
                ByteArrayInputStream(byteArrayOf())
            } else stream.createInputStream()
            val headers = mutableMapOf("Accept-Ranges" to "bytes", "Cache-Control" to "no-store")
            if (part == null) {
                if (size > 0) headers["Content-Length"] = size.toString()
                WebResourceResponse(mime, null, 200, "OK", headers, input)
            } else {
                val count = part.last - part.first + 1
                if (request.method == "GET" && !skip(input, part.first)) {
                    input.close()
                    return denied(404)
                }
                headers["Content-Length"] = count.toString()
                headers["Content-Range"] = "bytes ${part.first}-${part.last}/$size"
                WebResourceResponse(mime, null, 206, "Partial Content", headers, Limited(input, count))
            }
        } catch (_: Exception) { denied(404) }
    }

    private fun skip(input: InputStream, target: Long): Boolean {
        var left = target
        while (left > 0) {
            val next = input.skip(left)
            if (next > 0) left -= next
            else if (input.read() < 0) return false else left--
        }
        return true
    }

    private fun byteRange(raw: String?, size: Long): LongRange? {
        if (raw == null || size <= 0 || !raw.startsWith("bytes=") || ',' in raw) return null
        val parts = raw.removePrefix("bytes=").split('-', limit = 2)
        if (parts.size != 2) return null
        if (parts[0].isEmpty()) {
            val tail = parts[1].toLongOrNull()?.takeIf { it > 0 } ?: return null
            return (size - minOf(tail, size))..(size - 1)
        }
        val start = parts[0].toLongOrNull()?.takeIf { it in 0 until size } ?: return null
        val end = if (parts[1].isEmpty()) size - 1 else parts[1].toLongOrNull()?.coerceAtMost(size - 1) ?: return null
        return (start..end).takeUnless { it.isEmpty() }
    }

    private class Limited(input: InputStream, private var remaining: Long) : FilterInputStream(input) {
        override fun read(): Int {
            if (remaining <= 0) return -1
            val byte = super.read()
            if (byte >= 0) remaining--
            return byte
        }

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (length == 0) return 0
            if (remaining <= 0) return -1
            val bytes = super.read(buffer, offset, minOf(length.toLong(), remaining).toInt())
            if (bytes > 0) remaining -= bytes
            return bytes
        }
    }
}
