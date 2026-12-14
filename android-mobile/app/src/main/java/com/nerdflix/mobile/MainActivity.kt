package com.nerdflix.mobile

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.content.pm.PackageInfoCompat
import org.json.JSONObject
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch
import com.nerdflix.discovery.advertisedServers

/** The phone app is the web UI in a WebView: ask for the server address once, then load it. Pairing and everything else happens in the page. */
class MainActivity : ComponentActivity() {
    private val prefs by lazy { getSharedPreferences("app", MODE_PRIVATE) }
    private var web: WebView? = null
    private var fullscreen: View? = null
    private var hideFullscreen: (() -> Unit)? = null
    private var browser: View? = null // the built-in browser overlay, when open
    private var browserWeb: WebView? = null
    private var rootView: FrameLayout? = null
    private val backCallback = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            val overlay = browserWeb
            val main = web
            when {
                fullscreen != null -> hideFullscreen?.invoke()
                overlay?.canGoBack() == true -> overlay.goBack()
                browser != null -> closeBrowser()
                main?.canGoBack() == true -> main.goBack()
                else -> {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        onBackPressedDispatcher.addCallback(this, backCallback)
        if (android.os.Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 1) // so the "Playing" notification shows
        val url = prefs.getString("url", null)
        if (url == null) askAddress() else openWeb(url)
    }

    // Other addresses of the same server (LAN, public name), saved space-separated; the first that answers /api/health replaces the main one.
    private fun alts() = (prefs.getString("alt", "") ?: "").split(' ').filter { it.isNotBlank() }
    /** Saved addresses after switching [old] -> [good]: all known ones except the one in use, http(s) only, no duplicates. */
    private fun saveAddresses(good: String, known: List<String>) {
        val rest = (listOf(prefs.getString("url", "") ?: "") + alts() + known).filter { it.startsWith("http://") || it.startsWith("https://") }.map { it.trimEnd('/') }.distinct().filter { it != good.trimEnd('/') }
        prefs.edit().putString("url", good).putString("alt", rest.joinToString(" ")).apply()
    }
    private fun failover(dead: String) {
        Thread {
            val good = alts().firstOrNull { u -> runCatching { (java.net.URL("$u/api/health").openConnection() as java.net.HttpURLConnection).run { connectTimeout = 2500; readTimeout = 2500; try { responseCode == 200 } finally { disconnect() } } }.getOrDefault(false) }
            runOnUiThread { if (good != null) { saveAddresses(good, listOf(dead)); openWeb(good) } else askAddress("Could not reach $dead. Check the address and that the server is running.") }
        }.start()
    }
    /** Once the page has loaded, learn the server's other addresses with the signed-in token (each address is its own sign-in, so a switch asks once). */
    private fun learnAddresses(v: WebView) {
        v.evaluateJavascript("(async()=>{const t=localStorage.getItem('hmp_token');if(!t)return;const r=await fetch('/api/endpoints',{headers:{authorization:'Bearer '+t}});if(r.ok)HmpAndroid.endpoints(JSON.stringify(await r.json()))})().catch(()=>{})", null)
    }

    private fun normalize(s: String): String {
        val t = s.trim().trimEnd('/')
        return if (t.startsWith("http://") || t.startsWith("https://")) t else "http://$t"
    }

    private fun askAddress(error: String? = null) {
        val box = EditText(this).apply {
            hint = "nerdflix.local:8080 or your tailnet name"; setTextColor(Color.WHITE); setHintTextColor(Color.GRAY)
            inputType = InputType.TYPE_TEXT_VARIATION_URI; setSingleLine(); setText(prefs.getString("url", ""))
        }
        val msg = TextView(this).apply { setTextColor(Color.LTGRAY); text = error ?: "Enter the address of your Nerdflix server." }
        val go = Button(this).apply {
            text = "Connect"
            setOnClickListener { if (box.text.isNotBlank()) { val u = normalize(box.text.toString()); prefs.edit().putString("url", u).apply(); openWeb(u) } }
        }
        val search = Button(this).apply {
            text = "Find servers nearby"
            setOnClickListener {
                isEnabled = false
                text = "Searching…"
                lifecycleScope.launch {
                    val choices = advertisedServers(this@MainActivity)
                    if (!box.isAttachedToWindow) return@launch
                    isEnabled = true
                    text = "Find servers nearby"
                    if (choices.isEmpty()) {
                        msg.text = "No servers found. Check Wi-Fi or enter the address."
                    } else {
                        android.app.AlertDialog.Builder(this@MainActivity).setTitle("Choose a server")
                            .setItems(choices.toTypedArray()) { _, index -> box.setText(choices[index]) }
                            .show()
                    }
                }
            }
        }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER; setPadding(64, 64, 64, 64); setBackgroundColor(Color.BLACK)
            addView(TextView(context).apply { text = "Nerdflix"; textSize = 28f; setTextColor(Color.WHITE) })
            addView(msg); addView(box); addView(go); addView(search)
        })
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun openWeb(url: String) {
        val root = FrameLayout(this)
        val w = WebView(this).apply {
            setBackgroundColor(Color.BLACK)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            addJavascriptInterface(object { // the page calls HmpAndroid.playing(true|false) as media starts and stops
                @android.webkit.JavascriptInterface fun playing(on: Boolean) = runOnUiThread {
                    val i = Intent(this@MainActivity, KeepAlive::class.java)
                    if (on) startForegroundService(i) else stopService(i)
                }
                @android.webkit.JavascriptInterface fun endpoints(json: String) = runOnUiThread { // /api/endpoints from the server we are signed in to
                    runCatching { org.json.JSONObject(json).let { j -> listOf("lan", "direct").mapNotNull { k -> j.optString(k).takeIf { it.isNotEmpty() && it != "null" } } } }.getOrNull()?.let { saveAddresses(prefs.getString("url", url) ?: url, it) }
                }
                @android.webkit.JavascriptInterface fun openBrowser() = runOnUiThread { this@MainActivity.openBrowser() } // its presence tells the page this build has the browser
            }, "HmpAndroid")
            webViewClient = object : WebViewClient() {
                // Links to other sites open in the browser; the server stays in the app.
                override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean {
                    if (r.url.scheme == "hmp-browser") { runOnUiThread { openBrowser() }; return true }
                    if (r.url.host in (listOf(url) + alts()).map { Uri.parse(it).host }) return false
                    try { startActivity(Intent(Intent.ACTION_VIEW, r.url)) } catch (_: Exception) { /* no app handles this scheme */ }
                    return true
                }
                override fun onReceivedError(v: WebView, r: WebResourceRequest, e: WebResourceError) {
                    if (r.isForMainFrame) {
                        web = null
                        updateBackCallback()
                        failover(url)
                    }
                }
                override fun onPageFinished(v: WebView, u: String) { if (u.startsWith(url)) learnAddresses(v) }
                override fun doUpdateVisitedHistory(v: WebView, url: String, isReload: Boolean) {
                    if (v === web) updateBackCallback()
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onShowCustomView(v: View, cb: CustomViewCallback) {
                    fullscreen = v
                    hideFullscreen = { cb.onCustomViewHidden() }
                    root.addView(v, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    updateBackCallback()
                    @Suppress("DEPRECATION")
                    val immersive = View.SYSTEM_UI_FLAG_FULLSCREEN or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    @Suppress("DEPRECATION")
                    v.setSystemUiVisibility(immersive)
                }
                override fun onHideCustomView() {
                    fullscreen?.let { root.removeView(it) }
                    fullscreen = null; hideFullscreen = null
                    window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    updateBackCallback()
                }
            }
            loadUrl(url)
        }
        web = w; rootView = root
        checkUpdate(url, w)
        root.addView(w, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        setContentView(root)
        updateBackCallback()
    }

    /** A plain browser over the app: address bar, its own pages and players (video fullscreen works through the same chrome client). Back walks history, then closes it. */
    @SuppressLint("SetJavaScriptEnabled")
    private fun openBrowser() {
        if (browser != null) return
        val root = rootView ?: return
        val bw = WebView(this).apply {
            settings.javaScriptEnabled = true; settings.domStorageEnabled = true; settings.mediaPlaybackRequiresUserGesture = false
            webViewClient = WebViewClient()
            webChromeClient = web!!.webChromeClient
        }
        val addr = EditText(this).apply {
            hint = "Search or enter address"; setTextColor(Color.WHITE); setHintTextColor(Color.GRAY); setSingleLine()
            inputType = InputType.TYPE_TEXT_VARIATION_URI; imeOptions = android.view.inputmethod.EditorInfo.IME_ACTION_GO
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            setOnEditorActionListener { _, _, _ ->
                val t = text.toString().trim()
                if (t.isNotEmpty()) {
                    val target = when {
                        t.startsWith("http://", ignoreCase = true) || t.startsWith("https://", ignoreCase = true) -> t
                        t.contains(' ') || !t.contains('.') -> "https://duckduckgo.com/?q=" + Uri.encode(t)
                        else -> "https://$t"
                    }
                    bw.loadUrl(target)
                    getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(windowToken, 0)
                    bw.requestFocus()
                }
                true
            }
        }
        val close = Button(this).apply { text = "Close"; setOnClickListener { closeBrowser() } }
        val bar = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; addView(addr); addView(close) }
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.BLACK); fitsSystemWindows = true // keep the bar below the status bar
            addView(bar); addView(bw, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        }
        root.addView(col, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        browser = col; browserWeb = bw
        updateBackCallback()
        addr.requestFocus()
    }

    private fun closeBrowser() {
        browser?.let { rootView?.removeView(it) }; browser = null
        browserWeb?.destroy(); browserWeb = null
        updateBackCallback()
    }

    /** Asks the server for the newest phone build; if it is newer than this one, offers to download it in the browser. */
    private fun checkUpdate(url: String, source: WebView) = Thread {
        try {
            val connection = java.net.URL("$url/api/app/phone").openConnection() as java.net.HttpURLConnection
            connection.connectTimeout = 5000
            connection.readTimeout = 5000
            val manifest = try {
                if (connection.responseCode != 200) return@Thread
                connection.inputStream.bufferedReader().use { JSONObject(it.readText()) }
            } finally {
                connection.disconnect()
            }
            val code = when (val value = manifest.opt("versionCode")) {
                is Int -> value.toLong()
                is Long -> value
                else -> return@Thread
            }
            val installed = PackageInfoCompat.getLongVersionCode(packageManager.getPackageInfo(packageName, 0))
            if (code <= installed) return@Thread
            runOnUiThread {
                if (isFinishing || isDestroyed || web !== source) return@runOnUiThread
                android.app.AlertDialog.Builder(this).setTitle("Update available")
                    .setMessage("A newer version of the app is ready.")
                    .setPositiveButton("Download") { _, _ ->
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("$url/api/app/phone.apk")))
                    }
                    .setNegativeButton("Later", null).show()
            }
        } catch (_: Exception) { /* offline or no build published: stay quiet */ }
    }.start()

    private fun updateBackCallback() {
        // At the root, leave Back to the platform so its normal task behavior still applies.
        backCallback.isEnabled = fullscreen != null || browser != null || web?.canGoBack() == true
    }
}
