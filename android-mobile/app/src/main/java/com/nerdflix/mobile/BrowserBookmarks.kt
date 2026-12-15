package com.nerdflix.mobile

import android.app.AlertDialog
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.view.Gravity
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.TextView
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import com.nerdflix.host.browserAddress
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.util.UUID
import kotlin.coroutines.resume

/** Run profile operations only in the library player. The external page has no native bridge. */
internal class BrowserBookmarks(
    private val activity: ComponentActivity,
    private val player: WebView,
    private val origin: String,
    private val browser: WebView,
    private val current: () -> Boolean,
) {
    private var dialog: AlertDialog? = null
    private var pending: Job? = null
    private val adapter by lazy {
        activity.assets.open("profile-bookmarks.js").bufferedReader().use { it.readText() }
    }

    fun close() {
        pending?.cancel()
        dialog?.dismiss()
        dialog = null
    }

    fun show() = request(JSONObject().put("op", "list"))

    private fun message(text: String) = Toast.makeText(activity, text, Toast.LENGTH_SHORT).show()

    private fun request(input: JSONObject) {
        if (!current() || pending?.isActive == true) return
        pending = activity.lifecycleScope.launch {
            try {
                val reply = withTimeoutOrNull(10000) { runInPlayer(input) }
                if (!current()) return@launch
                when {
                    reply == null -> message("Open a signed-in library and try again.")
                    reply.has("error") -> message(reply.getString("error"))
                    reply.has("message") -> message(reply.getString("message"))
                    input.getString("op") == "list" -> display(reply)
                    input.getString("op") == "open" -> {
                        val url = browserAddress(reply.getString("navigate"))
                        if (url != null && url == input.getString("url")) browser.loadUrl(url)
                        else message("Bookmark unavailable.")
                    }
                    else -> message(if (input.getString("op") == "save") "Bookmark saved" else "Bookmark removed")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (current()) message("Could not access bookmarks. Check your library connection.")
            }
        }
    }

    private fun display(reply: JSONObject) {
        val scope = reply.getString("scope")
        val marks = reply.getJSONArray("marks")
        val page = browser.url?.let { browserAddress(it) }
        val title = browser.title?.trim()?.take(200)
        val options = mutableListOf<Pair<String, () -> Unit>>()
        val devices = reply.optJSONArray("devices")
        fun act(op: String, url: String, index: Int = -1, target: String? = null) {
            val data = JSONObject().put("op", op).put("scope", scope).put("url", url).put("index", index)
            if (target != null) data.put("target", target)
            if (op == "save") data.put("title", title)
            request(data)
        }
        if (page != null) {
            val saved = (0 until marks.length()).any { marks.getJSONObject(it).getString("u") == page }
            if (saved) options.add("Remove current bookmark" to { act("remove", page) })
            else options.add("Save current page" to { act("save", page) })
            if (devices != null && devices.length() > 0) {
                for (i in 0 until devices.length()) {
                    val device = devices.getJSONObject(i)
                    options.add(("Send to " + device.getString("name")) to {
                        act("send", page, target = device.getString("id"))
                    })
                }
            } else options.add("Queue for TV browser (any TV)" to { act("send", page) })
        }
        val actionCount = options.size
        for (i in 0 until marks.length()) {
            val mark = marks.getJSONObject(i)
            val url = mark.getString("u")
            val label = mark.getString("t").ifBlank { Uri.parse(url).host ?: url }
            options.add(label to { act("open", url, i) })
        }
        val density = activity.resources.displayMetrics.density
        fun dp(n: Int) = (density * n).toInt()
        val labels = object : ArrayAdapter<String>(activity, android.R.layout.simple_list_item_1, options.map { it.first }) {
            override fun getView(position: Int, recycled: android.view.View?, parent: ViewGroup): android.view.View {
                val row = super.getView(position, recycled, parent) as TextView
                val action = position < actionCount
                row.setTextColor(if (action) Color.WHITE else Color.rgb(198, 210, 229))
                row.textSize = 16f
                row.setSingleLine()
                row.ellipsize = android.text.TextUtils.TruncateAt.END
                row.setPadding(dp(22), 0, dp(22), 0)
                row.gravity = Gravity.CENTER_VERTICAL
                row.minHeight = dp(52)
                if (!action) row.text = "★    " + getItem(position)
                return row
            }
        }
        dialog = AlertDialog.Builder(activity, android.R.style.Theme_Material_Dialog_Alert)
            .setTitle("Bookmarks · " + reply.getString("profile"))
            .apply {
                if (options.isEmpty()) setMessage("Open a website to save your first bookmark.")
                else setAdapter(labels) { _, i -> options[i].second() }
            }
            .setNegativeButton("Close", null)
            .setOnDismissListener { dialog = null }
            .show().apply {
                window?.apply {
                    setBackgroundDrawable(GradientDrawable().apply {
                        setColor(Color.rgb(16, 21, 29))
                        cornerRadius = dp(20).toFloat()
                    })
                    setLayout(minOf(dp(480), (activity.resources.displayMetrics.widthPixels * .92f).toInt()),
                        ViewGroup.LayoutParams.WRAP_CONTENT)
                }
                getButton(AlertDialog.BUTTON_NEGATIVE).apply {
                    isAllCaps = false
                    setTextColor(Color.rgb(255, 112, 132))
                }
            }
    }

    private suspend fun evaluate(script: String): String? {
        if (!current()) return null
        return suspendCancellableCoroutine { continuation ->
            player.evaluateJavascript(script) { result ->
                if (continuation.isActive) continuation.resume(result)
            }
        }
    }

    // evaluateJavascript does not await promises. Use a single-use result slot with a bounded lifetime.
    private suspend fun runInPlayer(input: JSONObject): JSONObject? {
        val key = JSONObject.quote("nf_" + UUID.randomUUID().toString())
        val expected = JSONObject.quote(origin)
        val started = evaluate("""
            (() => {
              if (location.origin !== $expected) return false;
              const key = $key;
              const deadline = performance.now() + 10000;
              setTimeout(() => delete window[key], 11000);
              $adapter($input).then(data => {
                if (performance.now() < deadline) window[key] = data;
              });
              return true;
            })()
        """.trimIndent())
        if (started != "true") return null
        while (current()) {
            delay(100)
            val result = evaluate("""
                (() => {
                  if (location.origin !== $expected) return false;
                  const data = window[$key];
                  if (data) delete window[$key];
                  return data || null;
                })()
            """.trimIndent()) ?: return null
            if (result == "false") return null
            if (result != "null") return JSONObject(result)
        }
        return null
    }
}
