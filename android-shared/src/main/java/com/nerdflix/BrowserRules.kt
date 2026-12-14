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

internal fun browserAddress(raw: String, page: String? = null, shield: Boolean = false, redirect: Boolean = false): String? {
    if (LibraryNative.available()) {
        val request = JSONObject().put("version", 1).put("generation", 1).put("op", "browser_navigation")
            .put("url", raw).put("page", page ?: JSONObject.NULL).put("shield", shield).put("redirect", redirect)
        val result = runCatching {
            JSONObject(LibraryNative.batch(request.toString()) ?: "").getJSONObject("result")
        }.getOrNull() ?: return null
        return result.optString("url").takeIf { result.optBoolean("allowed") && it.isNotEmpty() }
    }
    val uri = runCatching { Uri.parse(raw) }.getOrNull() ?: return null
    return raw.takeIf { uri.scheme in setOf("http", "https") && uri.host != null && uri.userInfo.isNullOrEmpty() }
}

private fun shieldKey(page: String?): String = "shield:" + page?.let { Uri.parse(it).host }.orEmpty()

internal fun browserShield(context: Activity, page: String?): Boolean =
    context.getSharedPreferences("browser", Activity.MODE_PRIVATE).getBoolean(shieldKey(page), true)

internal fun saveBrowserShield(context: Activity, page: String?, enabled: Boolean) {
    context.getSharedPreferences("browser", Activity.MODE_PRIVATE).edit().putBoolean(shieldKey(page), enabled).apply()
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
