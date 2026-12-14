package com.nerdflix.host

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.webkit.PermissionRequest
import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

private fun browserOperation(op: String, args: JSONObject.() -> Unit): JSONObject? {
    if (!LibraryNative.available()) return null
    val request = JSONObject().put("version", 1).put("generation", 1).put("op", op).apply(args)
    return runCatching {
        JSONObject(LibraryNative.batch(request.toString()) ?: "").getJSONObject("result")
    }.getOrNull()
}

internal fun browserAddress(raw: String, page: String? = null, shield: Boolean = false, redirect: Boolean = false): String? {
    if (LibraryNative.available()) {
        val result = browserOperation("browser_navigation") {
            put("url", raw).put("page", page ?: JSONObject.NULL).put("shield", shield).put("redirect", redirect)
        } ?: return null
        return result.optString("url").takeIf { result.optBoolean("allowed") && it.isNotEmpty() }
    }
    if (raw.length > 2_000 || raw.any(Char::isISOControl)) return null
    val uri = runCatching { Uri.parse(raw) }.getOrNull() ?: return null
    return raw.takeIf { uri.scheme?.lowercase() in setOf("http", "https") && !uri.host.isNullOrEmpty() && uri.userInfo == null }
}

private fun shieldKey(page: String?): String = "shield:" + page?.let { Uri.parse(it).host }.orEmpty()

internal fun browserShield(context: Activity, page: String?): Boolean =
    context.getSharedPreferences("browser", Activity.MODE_PRIVATE).getBoolean(shieldKey(page), true)

internal fun saveBrowserShield(context: Activity, page: String?, enabled: Boolean) {
    context.getSharedPreferences("browser", Activity.MODE_PRIVATE).edit().putBoolean(shieldKey(page), enabled).apply()
}

private fun scriptsKey(page: String?): String = "nojs:" + page?.let { Uri.parse(it).host }.orEmpty()

internal fun browserScripts(context: Activity, page: String?): Boolean =
    !context.getSharedPreferences("browser", Activity.MODE_PRIVATE).getBoolean(scriptsKey(page), false)

internal fun saveBrowserScripts(context: Activity, page: String?, enabled: Boolean) {
    context.getSharedPreferences("browser", Activity.MODE_PRIVATE).edit().putBoolean(scriptsKey(page), !enabled).apply()
}

internal fun browserResourceBlocked(url: String, mainFrame: Boolean): Boolean =
    browserOperation("browser_resource") { put("url", url).put("main_frame", mainFrame) }
        ?.optBoolean("blocked") == true

/** Hides what is left of blocked ads (empty boxes). */
internal fun hideAdBoxes(view: WebView) {
    view.evaluateJavascript(
        "(function(){if(document.getElementById('nf-shield'))return;var s=document.createElement('style');s.id='nf-shield';" +
            "s.textContent='ins.adsbygoogle,[id^=\"google_ads\"],[id^=\"div-gpt-ad\"],[class~=\"adsbygoogle\"],[class~=\"ad-slot\"],[class~=\"ad-banner\"],[id~=\"ad-banner\"],iframe[src*=\"doubleclick\"],iframe[src*=\"googlesyndication\"]{display:none!important}';document.documentElement.appendChild(s)})()",
        null,
    )
}

internal object AdHosts {
    private const val LIST = "https://pgl.yoyo.org/adservers/serverlist.php?hostformat=nohtml&showintro=0&mimetype=plaintext"
    private const val MAX_BYTES = 1024 * 1024
    private const val FRESH_MS = 7 * 86_400_000L
    private var loaded = false

    /** Reads the last cached list first. Call off the main thread. */
    @Synchronized fun load(dir: File) {
        if (loaded || !LibraryNative.available()) return
        val file = File(dir, "adhosts.txt")
        loaded = runCatching { file.inputStream().use { install(it.readHosts()) } }.getOrDefault(false)
        if (!loaded || System.currentTimeMillis() - file.lastModified() > FRESH_MS) {
            runCatching {
                val connection = URL(LIST).openConnection() as HttpURLConnection
                connection.connectTimeout = 5_000
                connection.readTimeout = 5_000
                try {
                    val text = connection.inputStream.use { it.readHosts() }
                    if (install(text)) {
                        loaded = true
                        val cache = android.util.AtomicFile(file)
                        val stream = cache.startWrite()
                        try {
                            stream.write(text.toByteArray(Charsets.UTF_8))
                            cache.finishWrite(stream)
                        } catch (error: java.io.IOException) {
                            cache.failWrite(stream)
                            throw error
                        }
                    }
                } finally {
                    connection.disconnect()
                }
            }
        }
    }

    private fun install(text: String): Boolean =
        (browserOperation("browser_filter_load") { put("hosts", text) }?.optInt("count") ?: 0) > 0

    private fun InputStream.readHosts(): String {
        val result = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            val read = read(buffer)
            if (read == -1) return result.toString(Charsets.UTF_8.name())
            if (result.size() + read > MAX_BYTES) throw java.io.IOException("Browser host list is too large")
            result.write(buffer, 0, read)
        }
    }
}

internal fun configureExternalBrowser(view: WebView, context: Activity) {
    if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
        WebViewCompat.setProfile(view, "NerdflixExternalBrowser")
    }
    view.settings.allowFileAccess = false
    view.settings.allowContentAccess = false
    view.settings.setSupportMultipleWindows(false)
    view.settings.javaScriptCanOpenWindowsAutomatically = false
    view.setDownloadListener { raw, _, _, _, _ ->
        val url = browserAddress(raw) ?: return@setDownloadListener
        AlertDialog.Builder(context).setTitle("Open download?")
            .setMessage(Uri.parse(url).host.orEmpty())
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Open") { _, _ ->
                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
            }.show()
    }
}

internal fun protectedPlayback(activity: Activity, request: PermissionRequest?) {
    request ?: return
    val drm = PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID
    if (request.resources.none { it == drm } || browserAddress(request.origin.toString()) == null) {
        request.deny()
        return
    }
    val dialog = AlertDialog.Builder(activity).setTitle("Allow protected playback?")
        .setMessage(request.origin.host.orEmpty())
        .setNegativeButton("Deny") { _, _ -> request.deny() }
        .setPositiveButton("Allow") { _, _ -> runCatching { request.grant(arrayOf(drm)) } }
    dialog.setOnCancelListener { request.deny() }.show()
}
