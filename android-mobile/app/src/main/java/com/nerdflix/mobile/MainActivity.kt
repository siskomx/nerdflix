package com.nerdflix.mobile

import android.annotation.SuppressLint
import android.app.AlertDialog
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
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.content.pm.PackageInfoCompat
import org.json.JSONObject
import org.json.JSONTokener
import androidx.lifecycle.lifecycleScope
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.launch
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume
import com.nerdflix.discovery.advertisedServers
import com.nerdflix.host.HostEntry
import com.nerdflix.host.CombinedHttpError
import com.nerdflix.host.CombinedSource
import com.nerdflix.host.LibraryMode
import com.nerdflix.host.MediaOwner
import com.nerdflix.host.RegisteredServer
import com.nerdflix.host.ServerRegistry
import com.nerdflix.host.SourceConnection
import com.nerdflix.host.DeviceLibraryActivity
import com.nerdflix.host.browserAddress
import com.nerdflix.host.AdHosts
import com.nerdflix.host.browserResourceBlocked
import com.nerdflix.host.browserScripts
import com.nerdflix.host.browserShield
import com.nerdflix.host.hideAdBoxes
import com.nerdflix.host.saveBrowserScripts
import com.nerdflix.host.saveBrowserShield
import com.nerdflix.host.configureExternalBrowser
import com.nerdflix.host.protectedPlayback
import com.nerdflix.host.checkedOrigin
import com.nerdflix.host.combinedRequest
import com.nerdflix.host.selectLibrarySources

/** The phone app is the web UI in a WebView: ask for the server address once, then load it. Pairing and everything else happens in the page. */
class MainActivity : ComponentActivity() {
    private val prefs by lazy { getSharedPreferences("app", MODE_PRIVATE) }
    private var registry: ServerRegistry? = null
    private var localAddress: String? = null
    private var pendingLocalToken: String? = null
    private var web: WebView? = null
    private var displayedOrigin: String? = null
    private val phoneCast by lazy {
        PhoneCast(this, { page, origin -> page === web && displayedOrigin == origin }, ::browserCredential)
    }
    private var playingPage: WebView? = null
    private var playingOrigin: String? = null
    private var playbackServiceRunning = false
    private val retiringPages = mutableSetOf<WebView>()
    private var libraryPages: FrameLayout? = null
    private var addressForm: View? = null
    private var fullscreen: View? = null
    private var hideFullscreen: (() -> Unit)? = null
    private var browser: View? = null // the built-in browser overlay, when open
    private var browserWeb: WebView? = null
    private var bookmarkMenu: BrowserBookmarks? = null
    private var rootView: FrameLayout? = null
    private var rememberingLibrary: Job? = null
    private var combiningLibraries: Job? = null
    private var combinedLibrariesDialog: AlertDialog? = null
    private data class CombinedPage(
        val source: CombinedSource,
        val title: PhoneTitle,
        val returning: PhoneLibraryReturn,
        var allowReturn: Boolean = true,
    )

    private var combinedPage: CombinedPage? = null
    private val backCallback = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            val overlay = browserWeb
            val main = web
            when {
                fullscreen != null -> hideFullscreen?.invoke()
                overlay?.canGoBack() == true -> overlay.goBack()
                browser != null -> closeBrowser()
                addressForm != null && main != null -> {
                    addressForm?.let { rootView?.removeView(it) }
                    addressForm = null
                    updateBackCallback()
                }
                main != null && returnFromCombined(main) -> Unit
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
        HostEntry.track(this)
        onBackPressedDispatcher.addCallback(this, backCallback)
        if (android.os.Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 1) // so the "Playing" notification shows
        val legacy = prefs.getString("url", null)
        if (HostEntry.available(this) || supportsLibraryBridge()) {
            val sources = ServerRegistry(this)
            registry = sources
            if (legacy != null) sources.migrate(legacy, emptyList(), null,
                JSONObject().put("url", legacy).put("alt", prefs.getString("alt", "")).toString())
            val selected = if (sources.available().none { it.local } && sources.list().any { it.local }) sources.returnToClient(resetBrowser = true)
                else sources.selected()
            lifecycleScope.launch {
                HostEntry.runningHost.collect { if (sources.available().none { it.local }) returnToClient() }
            }
            sources.available().firstOrNull { it.local }?.let { local ->
                localAddress = local.origin
                pendingLocalToken = local.session()?.credential
            }
            if (selected == null) askAddress() else openWeb(selected.origin)
        } else if (legacy == null) askAddress() else openWeb(legacy)
    }

    @Deprecated("Activity compatibility bridge")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != HostEntry.REQUEST || resultCode != RESULT_OK) return
        when (val selection = HostEntry.selection(data)) {
            HostEntry.Selection.Client -> returnToClient()
            is HostEntry.Selection.Local -> {
                val sources = registry ?: return
                val local = sources.enterLocal(selection.address, selection.hostId, selection.device)
                if (local == null) {
                    Toast.makeText(this, "Could not open the local library. Check the running host and app build.", Toast.LENGTH_LONG).show()
                    return
                }
                localAddress = selection.address
                pendingLocalToken = selection.device
                openWeb(selection.address)
                if (selection.mesh) chooseCombinedLibraries(local.session())
            }
            null -> Unit
        }
    }

    private fun returnToClient() {
        val sources = registry ?: return
        if (sources.list().none { it.local }) return
        combiningLibraries?.cancel()
        combinedLibrariesDialog?.dismiss()
        combinedLibrariesDialog = null
        val remote = sources.returnToClient(resetBrowser = true)
        val stoppedOrigin = localAddress
        if (playingOrigin == stoppedOrigin && playingOrigin != null) {
            val stoppedPage = playingPage
            playingPage = null
            playingOrigin = null
            syncPlaybackService(false)
            if (stoppedPage != null && stoppedPage !== web) finishPlaybackPage(stoppedPage, stoppedOrigin)
        }
        if (displayedOrigin == stoppedOrigin && stoppedOrigin != null) {
            phoneCast.reset()
            closeBrowser()
            hideFullscreen?.invoke()
            web?.let { finishPlaybackPage(it, stoppedOrigin) }
            web = null
            displayedOrigin = null
        }
        localAddress = null
        pendingLocalToken = null
        combinedPage?.returning?.close()
        combinedPage = null
        if (remote == null) askAddress()
        else if (web == null || displayedOrigin != remote.origin) openWeb(remote.origin)
        updateBackCallback()
    }

    private fun hostButton() = Button(this).apply {
        text = if (web == null) "Share media from this device" else "Servers & libraries"
        isAllCaps = false
        setOnClickListener {
            if (web == null) {
                HostEntry.open(this@MainActivity, HostEntry.REQUEST)
                return@setOnClickListener
            }
            val sources = registry?.available().orEmpty()
            val actions = buildList {
                add("All libraries" to { chooseCombinedLibraries() })
                add("Connect another library" to { askAddress() })
                if (HostEntry.available(this@MainActivity)) {
                    val title = if (HostEntry.runningHost.value == null) "Share media from this device" else "My server (running)"
                    add(title to { HostEntry.open(this@MainActivity, HostEntry.REQUEST) })
                }
            }
            val menu = AlertDialog.Builder(this@MainActivity).setTitle(registry?.selected()?.label?.let { "Watching from $it" } ?: "Libraries")
                .setItems((actions.map { it.first } + sources.map { it.label }).toTypedArray()) { _, index ->
                    if (index < actions.size) actions[index].second()
                    else {
                        val choice = sources[index - actions.size]
                        if (choice.local) HostEntry.open(this@MainActivity, HostEntry.REQUEST)
                        else registry?.choose(choice.id)?.let { openWeb(it.origin) }
                    }
                }
            if (sources.any { !it.local }) menu.setNeutralButton("Manage saved servers") { _, _ -> manageServer() }
            menu.show()
        }
    }

    private suspend fun browserCredential(page: WebView, origin: String): JSONObject? =
        withTimeoutOrNull(2000) { suspendCancellableCoroutine { continuation ->
            page.evaluateJavascript("""
                (function() {
                  if (location.origin !== ${JSONObject.quote(origin)}) return null;
                  return JSON.stringify({token: localStorage.getItem("hmp_token"), profile: localStorage.getItem("hmp_profile")});
                })()
            """.trimIndent()) { result ->
                if (continuation.isActive) continuation.resume(runCatching {
                    (JSONTokener(result).nextValue() as? String)?.let(::JSONObject)
                }.getOrNull())
            }
        } }

    private suspend fun rememberBrowserSession(page: WebView, origin: String): Boolean {
        val sources = registry ?: return false
        val server = sources.selected()?.takeIf { it.origin == origin } ?: return false
        val state = browserCredential(page, origin) ?: return false
        if (page !== web || displayedOrigin != origin) return false
        val token = (state.opt("token") as? String)?.takeIf { it.isNotBlank() && it.length <= 512 }
        val profile = if (token == null) null else try {
            val source = SourceConnection(MediaOwner(server.id, "", "browse", ""), origin, token)
            pairedAdult(JSONObject(source.combinedRequest("GET", "/api/me")), token)
        } catch (e: CancellationException) {
            throw e
        } catch (e: CombinedHttpError) {
            if (e.status != 401 && e.status != 403) return false
            null
        } catch (_: Exception) {
            return false
        }
        val stillCurrent = page === web && displayedOrigin == origin && sources.selected()?.id == server.id
        if (stillCurrent && browserCredential(page, origin)?.opt("token") == state.opt("token")
            && page === web && sources.selected()?.id == server.id
        ) {
            if (server.local) {
                val local = server.session() ?: return false
                return profile != null && profile.id == local.owner.profileId && local.matchesCredential(profile.credential)
            }
            sources.rememberBrowserProfile(server.id, origin, profile)
            return profile != null
        }
        return false
    }

    private fun chooseCombinedLibraries(local: SourceConnection? = null) {
        val page = web ?: return
        val origin = displayedOrigin ?: return
        val records = registry ?: return
        val mode = if (local != null || records.selected()?.local == true || HostEntry.mode == HostEntry.MESH) {
            LibraryMode.MESH
        } else LibraryMode.CLIENT
        combiningLibraries?.cancel()
        combiningLibraries = lifecycleScope.launch {
            val allowed = if (local == null) rememberBrowserSession(page, origin) else try {
                local.origin == origin && ownsCombinedSession(CombinedSource("", local)) && local.isPairedAdult()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                false
            }
            if (page !== web || displayedOrigin != origin) return@launch
            if (!allowed) {
                Toast.makeText(this@MainActivity, "Pair an unlocked adult profile on this library first.", Toast.LENGTH_LONG).show()
                return@launch
            }
            val servers = records.available()
            val profiles = servers.mapNotNull { server ->
                server.session()?.takeIf { it.credential.isNotBlank() }?.let { session ->
                    val label = server.profiles.first { it.id == session.owner.profileId }.label
                    server.id to CombinedSource("${server.label} · $label", session)
                }
            }.toMap()
            val requested = servers.sortedBy { it.origin != origin }.map { it.id }
            val candidateIds = selectLibrarySources(mode, servers, requested) { it.id in profiles }
            if (candidateIds == null) {
                Toast.makeText(this@MainActivity, "Could not load the selected libraries. Check server settings and try again.", Toast.LENGTH_LONG).show()
                return@launch
            }
            val sources = candidateIds.mapNotNull(profiles::get)
            if (mode == LibraryMode.CLIENT && sources.size < 2) {
                Toast.makeText(this@MainActivity, "Open and pair a device on at least two libraries before using All libraries.", Toast.LENGTH_LONG).show()
                return@launch
            }
            val lockedLocal = HostEntry.runningHost.value?.id?.takeIf { mode == LibraryMode.MESH }
            val selected = BooleanArray(sources.size) { index ->
                if (mode == LibraryMode.MESH) candidateIds[index] == lockedLocal else sources[index].session.origin == origin
            }
            AlertDialog.Builder(this@MainActivity).setTitle("Choose library profiles")
                .setMultiChoiceItems(sources.map { it.label }.toTypedArray(), selected) { dialog, index, checked ->
                    val locked = candidateIds[index] == lockedLocal
                    selected[index] = checked || locked
                    if (locked) (dialog as AlertDialog).listView.setItemChecked(index, true)
                }
                .setPositiveButton("Browse") { _, _ ->
                    if (page !== web || displayedOrigin != origin) return@setPositiveButton
                    val chosenIds = candidateIds.filterIndexed { index, _ -> selected[index] }
                    val chosen = selectLibrarySources(mode, records.available(), chosenIds) { server ->
                        profiles[server.id]?.let(::ownsCombinedSession) == true
                    }?.mapNotNull(profiles::get) ?: return@setPositiveButton
                    if (chosen.isNotEmpty()) {
                        combinedPage?.returning?.close()
                        combinedLibrariesDialog?.dismiss()
                        combinedPage = null
                        if (mode == LibraryMode.MESH) HostEntry.mode = HostEntry.MESH
                        updateBackCallback()
                        combinedLibrariesDialog = showPhoneLibraries(chosen, ::openCombinedTitle)
                    }
                }
                .setNegativeButton("Cancel", null).show()
        }
    }

    internal fun ownsCombinedSession(source: CombinedSource): Boolean =
        registry?.available()?.any { server ->
            server.id == source.session.owner.serverId && server.origin == source.session.origin &&
                server.profiles.any { it.id == source.session.owner.profileId && source.session.matchesCredential(it.credential) }
        } == true

    private fun openCombinedTitle(source: CombinedSource, title: PhoneTitle, returning: PhoneLibraryReturn) {
        val currentPage = web
        lifecycleScope.launch {
            val available = try { source.session.isPairedAdult() } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) { false }
            if (web !== currentPage) {
                returning.close()
                return@launch
            }
            val sources = registry
            val server = sources?.list()?.firstOrNull { it.id == source.session.owner.serverId && it.origin == source.session.origin }
            if (!available || server == null || !ownsCombinedSession(source)) {
                returning.reopen()
                Toast.makeText(this@MainActivity, "Open this library and verify its paired profile before trying again.", Toast.LENGTH_LONG).show()
                return@launch
            }
            checkNotNull(sources).choose(server.id)
            openWeb(server.origin, CombinedPage(source, title, returning))
        }
    }

    private fun returnFromCombined(page: WebView): Boolean {
        val current = combinedPage?.takeIf { it.allowReturn && it.source.session.origin == displayedOrigin } ?: return false
        current.allowReturn = false
        if (!ownsCombinedSession(current.source)) {
            current.returning.close()
            combinedPage = null
            return false
        }
        lifecycleScope.launch {
            val origin = current.source.session.origin
            val token = browserCredential(page, origin)?.opt("token") as? String
            if (page !== web || combinedPage !== current || token == null || !current.source.session.matchesCredential(token) ||
                !ownsCombinedSession(current.source)) {
                current.returning.close()
                if (combinedPage === current) combinedPage = null
            } else {
                page.evaluateJavascript("""
                    if (location.origin === ${JSONObject.quote(origin)}) {
                      window.dispatchEvent(new CustomEvent("nerdflix:close-player", {
                        cancelable: true, detail: { mediaId: "${current.title.id}" }
                      }));
                    }
                """.trimIndent(), null)
                current.returning.reopen()
            }
            updateBackCallback()
        }
        return true
    }

    private fun navigateCombinedTitle(page: WebView, request: CombinedPage) {
        lifecycleScope.launch {
            val (source, title, returning) = request
            val origin = source.session.origin
            val token = browserCredential(page, origin)?.opt("token") as? String
            if (combinedPage !== request || page !== web || displayedOrigin != origin) return@launch
            if (token == null || !source.session.matchesCredential(token) || !ownsCombinedSession(source)) {
                combinedPage = null
                returning.reopen()
                updateBackCallback()
                Toast.makeText(this@MainActivity, "Sign in to this library with the paired profile to open this title.", Toast.LENGTH_LONG).show()
                return@launch
            }
            page.evaluateJavascript("""
                if (location.origin === ${JSONObject.quote(origin)}) location.hash = "#/title/${title.id}";
            """.trimIndent(), null)
        }
    }

    private fun manageServer() {
        val sources = registry ?: return
        val remotes = sources.list().filterNot { it.local }
        if (remotes.isEmpty()) return
        android.app.AlertDialog.Builder(this).setTitle("Manage a saved server")
            .setItems(remotes.map { it.label }.toTypedArray()) { _, index ->
                val server = remotes[index]
                val name = EditText(this).apply {
                    setText(server.label)
                    filters = arrayOf(android.text.InputFilter.LengthFilter(80))
                    setSingleLine()
                }
                android.app.AlertDialog.Builder(this).setTitle("Manage ${server.label}").setView(name)
                    .setNegativeButton("Cancel", null)
                    .setPositiveButton("Rename") { _, _ -> sources.rename(server.id, name.text.toString()) }
                    .setNeutralButton("Forget") { _, _ ->
                        android.app.AlertDialog.Builder(this).setTitle("Forget ${server.label}?")
                            .setMessage("This library will require signing in again on this phone.")
                            .setNegativeButton("Cancel", null)
                            .setPositiveButton("Forget") { _, _ -> forgetLibrary(server) }.show()
                    }.show()
            }.show()
    }

    private fun forgetLibrary(server: RegisteredServer) {
        val sources = registry ?: return
        sources.forget(server.id, resetBrowser = true)
        val visible = displayedOrigin == server.origin
        val retired = if (visible) web else playingPage?.takeIf { playingOrigin == server.origin }
        if (retired != null && retired === playingPage) {
            playingPage = null
            playingOrigin = null
            syncPlaybackService(false)
        }
        if (visible) {
            closeBrowser()
            hideFullscreen?.invoke()
            web = null
            displayedOrigin = null
        }
        retired?.let { finishPlaybackPage(it, server.origin) }
        if (visible) {
            val next = sources.selected()?.takeUnless { it.local }
            if (next == null) askAddress() else openWeb(next.origin)
        }
    }

    // Other addresses of the same server (LAN, public name), saved space-separated; the first that answers /api/health replaces the main one.
    private fun alts() = if (registry != null) emptyList() else (prefs.getString("alt", "") ?: "").split(' ').filter { it.isNotBlank() }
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
        phoneCast.reset()
        val box = EditText(this).apply {
            hint = "Server address"; setTextColor(Color.WHITE); setHintTextColor(Color.LTGRAY)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setSingleLine()
            if (error != null) setText(registry?.selected()?.takeUnless { it.local }?.origin ?: prefs.getString("url", ""))
        }
        val msg = TextView(this).apply { setTextColor(Color.LTGRAY); textSize = 16f; accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE; text = error ?: "Find your server on the same Wi-Fi or enter its address." }
        val go = Button(this).apply {
            text = "Connect"
            setOnClickListener {
                if (box.text.isBlank()) {
                    box.requestFocus()
                    box.error = "Enter an address such as nerdflix.local:8080"
                } else {
                    val address = normalize(box.text.toString())
                    if (registry != null) {
                        val selected = checkedOrigin(address)?.let { registry?.ensureRemote(it) }
                        if (selected == null) msg.text = "Enter a valid HTTP or HTTPS server address."
                        else openWeb(selected.origin)
                    } else {
                        prefs.edit().putString("url", address).apply()
                        openWeb(address)
                    }
                }
            }
        }
        val search = Button(this).apply {
            text = "Find servers nearby"
            setOnClickListener {
                isEnabled = false
                text = "Looking for nearby servers..."
                lifecycleScope.launch {
                    val choices = advertisedServers(this@MainActivity)
                    if (!box.isAttachedToWindow) return@launch
                    isEnabled = true
                    text = "Find servers nearby"
                    if (choices.isEmpty()) {
                        msg.text = "No servers found. Check Wi-Fi or enter the address."
                    } else {
                        android.app.AlertDialog.Builder(this@MainActivity).setTitle("Choose a server")
                            .setItems(choices.toTypedArray()) { _, index -> box.setText(choices[index]); go.performClick() }
                            .show()
                    }
                }
            }
        }
        val fields = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            val pad = (24 * resources.displayMetrics.density).toInt()
            setPadding(pad, pad, pad, pad)
            addView(TextView(context).apply { text = "Nerdflix"; textSize = 28f; setTextColor(Color.WHITE) })
            search.backgroundTintList = android.content.res.ColorStateList.valueOf(Color.rgb(190, 34, 48))
            search.setTextColor(Color.WHITE)
            val manual = Button(context).apply {
                text = "Enter address manually"
                isAllCaps = false
                setOnClickListener {
                    visibility = View.GONE
                    box.visibility = View.VISIBLE
                    go.visibility = View.VISIBLE
                    box.requestFocus()
                }
            }
            search.isAllCaps = false
            if (error == null) {
                box.visibility = View.GONE
                go.visibility = View.GONE
            } else manual.visibility = View.GONE
            addView(msg); addView(search); addView(manual); addView(box); addView(go)
            if (HostEntry.available(this@MainActivity) && web == null) addView(hostButton())
        }
        val form = android.widget.ScrollView(this).apply {
            isFillViewport = true
            setBackgroundColor(Color.rgb(13, 13, 13))
            addView(fields)
        }
        val root = rootView
        if (registry != null && root != null) {
            addressForm?.let { root.removeView(it) }
            addressForm = form
            root.addView(form, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            form.isClickable = true
            updateBackCallback()
        } else setContentView(form)
    }

    private fun setPlaying(on: Boolean) {
        val intent = Intent(this, KeepAlive::class.java)
        if (on) startForegroundService(intent) else stopService(intent)
    }

    private fun syncPlaybackService(on: Boolean) {
        if (playbackServiceRunning == on) return
        if (runCatching { setPlaying(on) }.isSuccess) playbackServiceRunning = on
    }

    private fun releasePage(page: WebView) {
        page.stopLoading()
        (page.parent as? ViewGroup)?.removeView(page)
        page.destroy()
    }

    private fun finishPlaybackPage(page: WebView, forgotten: String? = null) {
        retiringPages.add(page)
        page.alpha = 0f
        page.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        fun dispose() {
            if (retiringPages.remove(page)) releasePage(page)
        }
        page.postDelayed({ dispose() }, 750)
        val clearSession = if (forgotten == null) "" else """
            if (location.origin === ${JSONObject.quote(forgotten)}) {
              localStorage.removeItem("hmp_token");
              localStorage.removeItem("hmp_profile");
              return true;
            }
        """.trimIndent()
        page.evaluateJavascript("""
            (function() {
              if (window.dispatchEvent(new Event("nerdflix:close-player", {cancelable: true}))) {
                window.dispatchEvent(new Event("pagehide"));
                document.querySelectorAll("video,audio").forEach(media => media.pause());
              }
              $clearSession
              return false;
            })()
        """.trimIndent()) { cleared ->
            if (cleared == "true" && forgotten != null) registry?.browserResetDone(forgotten)
            dispose()
        }
    }

    private fun supportsLibraryBridge() = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
        WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)

    private fun installLibraryBridge(view: WebView, origin: String) {
        if (!supportsLibraryBridge()) return
        val origins = setOf(origin)
        if (phoneCast.available) {
            WebViewCompat.addWebMessageListener(view, "NerdflixCast", origins) { source, message, sender, mainFrame, _ ->
                if (mainFrame && source === web && displayedOrigin == origin && browser == null &&
                    checkedOrigin(sender.toString()) == origin) phoneCast.message(source, origin, message.data)
            }
        }
        var reset: ScriptHandler? = null
        WebViewCompat.addWebMessageListener(view, "NerdflixLibrary", origins) { source, message, sender, mainFrame, _ ->
            if (!mainFrame || checkedOrigin(sender.toString()) != origin) return@addWebMessageListener
            when (message.data) {
                "playing" -> if (source === web || source === playingPage) {
                    val previous = playingPage
                    playingPage = source
                    playingOrigin = origin
                    if (previous != null && previous !== source && previous !== web) finishPlaybackPage(previous)
                    syncPlaybackService(true)
                }
                "paused" -> if (source === playingPage) syncPlaybackService(false)
                "progress-saved" -> {
                    val current = combinedPage
                    if (source === web && current != null && origin == current.source.session.origin) lifecycleScope.launch {
                        val token = browserCredential(source, origin)?.opt("token") as? String
                        if (source === web && combinedPage === current && token != null &&
                            current.source.session.matchesCredential(token) && ownsCombinedSession(current.source)) {
                            current.returning.invalidate()
                        }
                    }
                }
                "device" -> if (source === web) startActivity(Intent(this, DeviceLibraryActivity::class.java))
                "all-libraries" -> if (source === web && registry != null) chooseCombinedLibraries()
                "host-settings" -> if (source === web && HostEntry.available(this)) HostEntry.open(this, HostEntry.REQUEST)
                "browser" -> if (source === web) openBrowser()
                "session-cleared" -> if (source === web && reset != null) {
                    reset?.remove()
                    reset = null
                    registry?.browserResetDone(origin)
                }
                else -> {
                    val command = runCatching { JSONObject(message.data ?: "") }.getOrNull()
                    if (source === web && command?.optString("op") == "browser") {
                        browserAddress(command.optString("url"))?.let { openBrowser(it) }
                    }
                }
            }
        }
        if (registry?.needsBrowserReset(origin) == true) {
            reset = WebViewCompat.addDocumentStartJavaScript(view, """
                if (window === window.top) {
                  localStorage.removeItem("hmp_token");
                  localStorage.removeItem("hmp_profile");
                  NerdflixLibrary.postMessage("session-cleared");
                }
            """.trimIndent(), origins)
        }
        if (registry != null) WebViewCompat.addDocumentStartJavaScript(view, """
            if (window === window.top) {
              window.NerdflixLibraries = Object.freeze({ open: () => NerdflixLibrary.postMessage("all-libraries") });
            }
        """.trimIndent(), origins)
        if (HostEntry.available(this)) WebViewCompat.addDocumentStartJavaScript(view, """
            if (window === window.top) {
              window.NerdflixHostSettings = Object.freeze({ open: () => NerdflixLibrary.postMessage("host-settings") });
            }
        """.trimIndent(), origins)
        WebViewCompat.addDocumentStartJavaScript(view, """
            if (window === window.top) {
              window.HmpAndroid = Object.freeze({
                playing: on => NerdflixLibrary.postMessage(on ? "playing" : "paused"),
                openBrowser: () => NerdflixLibrary.postMessage("browser")
              });
              window.NerdflixDeviceLauncher = Object.freeze({ open: () => NerdflixLibrary.postMessage("device") });
              window.NerdflixBrowser = Object.freeze({ open: url => NerdflixLibrary.postMessage(JSON.stringify({op:"browser", url})) });
              window.addEventListener("nerdflix:progress-saved", () => NerdflixLibrary.postMessage("progress-saved"));
            }
        """.trimIndent(), origins)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private var nearbyOffered = false

    /** Once per launch, offer other Nerdflix libraries on the network. Pairing still needs approval on that library. */
    private fun offerNearbyLibraries(current: String) {
        if (nearbyOffered) return
        nearbyOffered = true
        lifecycleScope.launch {
            val declined = prefs.getStringSet("nearby_declined", emptySet()).orEmpty()
            val known = (registry?.list().orEmpty().map { it.origin } + current).map { it.trimEnd('/') }.toSet()
            val origin = runCatching { advertisedServers(this@MainActivity) }.getOrDefault(emptyList())
                .map { it.trimEnd('/') }.firstOrNull { it !in known && it !in declined } ?: return@launch
            if (isFinishing || isDestroyed) return@launch
            android.app.AlertDialog.Builder(this@MainActivity).setTitle("Another Nerdflix library nearby")
                .setMessage("$origin is on your network. Connect to it to browse its media here.")
                .setNegativeButton("Not now") { _, _ -> prefs.edit().putStringSet("nearby_declined", declined + origin).apply() }
                .setPositiveButton("Connect") { _, _ ->
                    val address = if (registry != null) checkedOrigin(origin)?.let { registry?.ensureRemote(it)?.origin } else origin
                    if (address != null) {
                        if (registry == null) prefs.edit().putString("url", address).apply()
                        openWeb(address)
                    }
                }.show()
        }
    }

    private fun openWeb(url: String, requestedTitle: CombinedPage? = null) {
        offerNearbyLibraries(url)
        if (displayedOrigin != url || requestedTitle != null) phoneCast.reset()
        rememberingLibrary?.cancel()
        combiningLibraries?.cancel()
        if (requestedTitle == null) combinedPage?.returning?.close()
        combinedPage = requestedTitle
        var pendingTitle = requestedTitle
        val hybrid = registry != null
        if (registry?.needsBrowserReset(url) == true && (
                !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT))) {
            combinedPage = null
            requestedTitle?.returning?.close()
            askAddress("Update Android System WebView before signing in to this library again.")
            return
        }
        closeBrowser()
        val root = if (hybrid) rootView ?: FrameLayout(this) else FrameLayout(this)
        if (hybrid) {
            hideFullscreen?.invoke()
            fullscreen?.let { root.removeView(it) }
            fullscreen = null
            hideFullscreen = null
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            addressForm?.let { root.removeView(it) }
            addressForm = null
            val old = web
            val retained = playingPage?.takeIf { playingOrigin == url }
            if (old != null && old !== retained) {
                if (old === playingPage) {
                    old.alpha = 0f
                    old.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                } else releasePage(old)
            }
            if (retained != null) {
                if (url == localAddress) pendingLocalToken = null
                retained.alpha = 1f
                retained.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
                showLibrary(root, retained, url)
                requestedTitle?.let { navigateCombinedTitle(retained, it) }
                return
            }
        }
        val w = WebView(this).apply {
            setBackgroundColor(Color.BLACK)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
                WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) installLibraryBridge(this, url)
            else if (!hybrid) addJavascriptInterface(object {
                @android.webkit.JavascriptInterface fun playing(on: Boolean) = runOnUiThread { setPlaying(on) }
                @android.webkit.JavascriptInterface fun endpoints(json: String) = runOnUiThread { // /api/endpoints from the server we are signed in to
                    if (registry != null) return@runOnUiThread
                    runCatching { org.json.JSONObject(json).let { j -> listOf("lan", "direct").mapNotNull { k -> j.optString(k).takeIf { it.isNotEmpty() && it != "null" } } } }.getOrNull()?.let { saveAddresses(prefs.getString("url", url) ?: url, it) }
                }
                @android.webkit.JavascriptInterface fun openBrowser() = runOnUiThread { this@MainActivity.openBrowser() } // its presence tells the page this build has the browser
            }, "HmpAndroid")
            webViewClient = object : WebViewClient() {
                // Links to other sites open in the browser; the server stays in the app.
                override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean {
                    if (hybrid) {
                        if (!r.isForMainFrame) return false
                        if (r.url.scheme == "hmp-browser") {
                            val activeOrigin = v.url?.let(Uri::parse)?.let { checkedOrigin("${it.scheme}://${it.authority}") }
                            if (r.hasGesture() && activeOrigin == url && v === web) openBrowser()
                            return true
                        }
                        val loaded = checkedOrigin("${r.url.scheme}://${r.url.authority}")
                        if (loaded == url) return false
                        if (r.url.scheme !in setOf("http", "https")) return true
                    } else if (r.url.scheme == "hmp-browser") {
                        if (r.isForMainFrame && r.hasGesture() && v === web && r.url.isHierarchical && r.url.host == "open") {
                            val target = r.url.getQueryParameter("url")
                            if (target == null) openBrowser() else browserAddress(target)?.let { openBrowser(it) }
                        }
                        return true
                    } else if (r.url.host in (listOf(url) + alts()).map { Uri.parse(it).host }) return false
                    try { startActivity(Intent(Intent.ACTION_VIEW, r.url)) } catch (_: Exception) { /* no app handles this scheme */ }
                    return true
                }
                override fun onReceivedError(v: WebView, r: WebResourceRequest, e: WebResourceError) {
                    if (!r.isForMainFrame || (hybrid && v !== web)) return
                    if (hybrid) {
                        askAddress(if (url == localAddress) "The local host is stopped." else "Could not reach $url.")
                    } else {
                        web = null
                        updateBackCallback()
                        failover(url)
                    }
                }
                override fun onPageFinished(v: WebView, u: String) {
                    if (hybrid && v !== web) return
                    if (url == localAddress) {
                        val origin = Uri.parse(u)
                        val expected = Uri.parse(url)
                        val device = pendingLocalToken
                        if (device != null && origin.scheme == "http" && origin.host == "127.0.0.1" && origin.port == expected.port) {
                            pendingLocalToken = null
                            val script = "(function(){if(location.origin!==" + JSONObject.quote(url) +
                                ")return;localStorage.setItem('hmp_token'," + JSONObject.quote(device) + ");location.reload()})()"
                            v.evaluateJavascript(script, null)
                            return
                        }
                    } else if (registry == null && u.startsWith(url)) learnAddresses(v)
                    if (hybrid) {
                        pendingTitle?.let { navigateCombinedTitle(v, it); pendingTitle = null }
                        rememberingLibrary?.cancel()
                        rememberingLibrary = lifecycleScope.launch { rememberBrowserSession(v, url) }
                    }
                }
                override fun doUpdateVisitedHistory(v: WebView, url: String, isReload: Boolean) {
                    if (v === web) updateBackCallback()
                }
                override fun onPageStarted(v: WebView, url: String?, icon: android.graphics.Bitmap?) {
                    if (v === web) phoneCast.reset()
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onShowCustomView(v: View, cb: CustomViewCallback) {
                    if (hybrid && this@apply !== web) {
                        cb.onCustomViewHidden()
                        return
                    }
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
        }
        showLibrary(root, w, url)
        w.loadUrl(url)
        if (url != localAddress) checkUpdate(url, w)
    }

    private fun showLibrary(root: FrameLayout, page: WebView, origin: String) {
        web = page
        displayedOrigin = origin
        val pages = if (registry == null) root else libraryPages ?: FrameLayout(this).also { container ->
            val chrome = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                fitsSystemWindows = true
                setBackgroundColor(Color.BLACK)
                addView(hostButton(), LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT).apply { gravity = Gravity.END })
                addView(container, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
            }
            root.addView(chrome, 0, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT))
            libraryPages = container
        }
        if (page.parent == null) pages.addView(page, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        page.bringToFront()
        if (rootView !== root) {
            rootView = root
            setContentView(root)
        }
        updateBackCallback()
    }

    /** A plain browser over the app: address bar, its own pages and players (video fullscreen works through the same chrome client). Back walks history, then closes it. */
    @SuppressLint("SetJavaScriptEnabled")
    private fun openBrowser(initial: String? = null) {
        if (browser != null) return
        val root = rootView ?: return
        lifecycleScope.launch(kotlinx.coroutines.Dispatchers.IO) { AdHosts.load(filesDir) }
        fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
        val player = web ?: return
        val origin = displayedOrigin?.let(::checkedOrigin) ?: return
        val addr = EditText(this)
        val bw = WebView(this).apply {
            configureExternalBrowser(this, this@MainActivity)
            settings.javaScriptEnabled = true; settings.domStorageEnabled = true; settings.mediaPlaybackRequiresUserGesture = false
            webViewClient = object : WebViewClient() {
                @Volatile var shield = true // read on the network thread
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    if (!request.isForMainFrame) return false
                    return browserAddress(request.url.toString(), view.url, browserShield(this@MainActivity, view.url), request.isRedirect) == null
                }
                override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                    shield = browserShield(this@MainActivity, url)
                    view.settings.javaScriptEnabled = browserScripts(this@MainActivity, url)
                }
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): android.webkit.WebResourceResponse? =
                    if (shield && browserResourceBlocked(request.url.toString(), request.isForMainFrame))
                        android.webkit.WebResourceResponse("text/plain", "utf-8", java.io.ByteArrayInputStream(ByteArray(0)))
                    else null
                override fun onPageFinished(view: WebView, url: String?) {
                    if (!addr.hasFocus() && !url.isNullOrBlank()) addr.setText(url)
                    if (shield && browserScripts(this@MainActivity, url)) hideAdBoxes(view)
                }
            }
            val playerChrome = web?.webChromeClient
            webChromeClient = object : WebChromeClient() {
                override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                    if (playerChrome == null) callback.onCustomViewHidden() else playerChrome.onShowCustomView(view, callback)
                }
                override fun onHideCustomView() { playerChrome?.onHideCustomView() }
                override fun onPermissionRequest(request: android.webkit.PermissionRequest?) {
                    runOnUiThread { protectedPlayback(this@MainActivity, request) }
                }
            }
        }
        addr.apply {
            setText(initial.orEmpty())
            setSelectAllOnFocus(true)
            textSize = 15f
            background = android.graphics.drawable.GradientDrawable().apply {
                setColor(Color.rgb(27, 32, 41)); cornerRadius = dp(12).toFloat()
            }
            setPadding(dp(12), 0, dp(12), 0)
            hint = "Search or enter address"; setTextColor(Color.WHITE); setHintTextColor(Color.GRAY); setSingleLine()
            inputType = InputType.TYPE_TEXT_VARIATION_URI; imeOptions = android.view.inputmethod.EditorInfo.IME_ACTION_GO
            layoutParams = LinearLayout.LayoutParams(0, dp(48), 1f)
            setOnEditorActionListener { _, _, _ ->
                val t = text.toString().trim()
                if (t.isNotEmpty()) {
                    val target = when {
                        t.startsWith("http://", ignoreCase = true) || t.startsWith("https://", ignoreCase = true) -> t
                        t.contains(' ') || !t.contains('.') -> "https://duckduckgo.com/?q=" + Uri.encode(t)
                        else -> "https://$t"
                    }
                    browserAddress(target)?.let(bw::loadUrl)
                    getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(windowToken, 0)
                    bw.requestFocus()
                }
                true
            }
        }
        val close = Button(this).apply { text = "Close"; setOnClickListener { closeBrowser() } }
        val shield = Button(this).apply {
            text = "Site settings"
            setOnClickListener {
                val host = bw.url?.let { Uri.parse(it).host } ?: return@setOnClickListener
                val on = booleanArrayOf(browserShield(this@MainActivity, bw.url), browserScripts(this@MainActivity, bw.url))
                AlertDialog.Builder(this@MainActivity).setTitle(host)
                    .setMultiChoiceItems(arrayOf("Block ads and ad redirects", "JavaScript"), on) { _, choice, checked -> on[choice] = checked }
                    .setPositiveButton("Apply") { _, _ ->
                        saveBrowserShield(this@MainActivity, bw.url, on[0])
                        saveBrowserScripts(this@MainActivity, bw.url, on[1])
                        bw.reload()
                    }.setNegativeButton("Cancel", null).show()
            }
        }
        fun control(label: String, description: String, action: () -> Unit) = Button(this).apply {
            text = label
            contentDescription = description
            setOnClickListener { action() }
            textSize = 21f
        }
        fun Button.polish() {
            isAllCaps = false
            minWidth = 0
            minimumWidth = 0
            setPadding(dp(6), 0, dp(6), 0)
            setTextColor(Color.WHITE)
            setBackgroundResource(android.R.drawable.list_selector_background)
        }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.rgb(8, 11, 16))
            setPadding(dp(8), dp(6), dp(8), dp(6))
            addView(addr)
            close.polish()
            addView(close, dp(62), dp(48))
        }
        val marks = BrowserBookmarks(this, player, origin, bw) {
            web === player && browserWeb === bw && displayedOrigin?.let(::checkedOrigin) == origin
        }
        bookmarkMenu = marks
        val controls = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setBackgroundColor(Color.rgb(16, 21, 28))
            val buttons = listOf(
                control("←", "Back") { if (bw.canGoBack()) bw.goBack() else closeBrowser() },
                control("→", "Forward") { if (bw.canGoForward()) bw.goForward() },
                control("⟳", "Reload") { bw.reload() },
                control("★", "Bookmarks") { marks.show() }, shield
            )
            buttons.forEach {
                it.polish()
                addView(it, LinearLayout.LayoutParams(0, dp(48), if (it === shield) 2.3f else 1f))
            }
        }
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.BLACK); fitsSystemWindows = true // keep the bar below the status bar
            addView(bar); addView(bw, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
            addView(controls)
        }
        root.addView(col, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        browser = col; browserWeb = bw
        updateBackCallback()
        if (initial != null) {
            browserAddress(initial)?.let(bw::loadUrl)
            bw.requestFocus()
        } else addr.requestFocus()
    }

    private fun closeBrowser() {
        bookmarkMenu?.close()
        bookmarkMenu = null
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

    override fun onDestroy() {
        phoneCast.reset()
        combinedLibrariesDialog?.dismiss()
        combinedLibrariesDialog = null
        combinedPage?.returning?.close()
        combinedPage = null
        closeBrowser()
        if (registry != null) {
            val pages = (listOfNotNull(web, playingPage) + retiringPages).distinct()
            web = null
            displayedOrigin = null
            playingPage = null
            retiringPages.clear()
            for (page in pages) releasePage(page)
            syncPlaybackService(false)
        }
        super.onDestroy()
    }

    private fun updateBackCallback() {
        // At the root, leave Back to the platform so its normal task behavior still applies.
        backCallback.isEnabled = fullscreen != null || browser != null || (addressForm != null && web != null) || combinedPage?.allowReturn == true || web?.canGoBack() == true
    }
}
