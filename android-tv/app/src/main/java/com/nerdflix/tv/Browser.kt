package com.nerdflix.tv

import android.annotation.SuppressLint
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import android.os.SystemClock
import android.view.MotionEvent
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import androidx.compose.foundation.background
import androidx.compose.foundation.rememberScrollState
import androidx.compose.ui.focus.focusRequester
import androidx.compose.foundation.verticalScroll
import android.view.View
import android.view.InputDevice
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.platform.LocalFocusManager
import android.view.ViewGroup
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.tv.material3.MaterialTheme
import androidx.compose.foundation.border
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.key.*
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.IntSize
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text

private const val START = "https://www.google.com"
/** A video address seen in the page's own network traffic (like BrowseHere's "Detected Videos"), with the page it came from (many hosts refuse it without that Referer). */
private data class SeenVideo(val url: String, val page: String)
private val MEDIA = Regex("""\.(m3u8|mpd|mp4|webm|mkv)(\?|#|$)""", RegexOption.IGNORE_CASE)
// Owned by the current server/profile, retained through playback but never persisted.
internal class BrowserPage {
    var url = START
    var remoteNavigation by mutableIntStateOf(0)
        private set

    fun openFromConnect(raw: String): Boolean {
        url = browserAddress(raw) ?: return false
        remoteNavigation++
        return true
    }
}


/** "youtube.com" -> https://youtube.com; anything with a space or no dot is a search. */
fun toUrl(s: String): String { val t = s.trim(); return when {
    t.startsWith("http://") || t.startsWith("https://") -> t
    t.contains(' ') || !t.contains('.') -> "https://www.google.com/search?q=" + java.net.URLEncoder.encode(t, "UTF-8")
    else -> "https://$t" } }

/** DNS-based blocking on top of [AdHosts], for this browser only. */
private object Ads { // ponytail: DoH answer cache never expires within a session; fine for a blocklist
    /** DoH endpoint from the server's setting ("" = off). Per-app: only this browser asks, the TV's own DNS is untouched. */
    @Volatile var doh = ""
    private val seen = java.util.concurrent.ConcurrentHashMap<String, Boolean>()
    /** Asks the DoH resolver (RFC 8484 wire format) about [host]; blocked = NXDOMAIN or a 0.0.0.0 answer. Fails open. Cached per host. */
    fun dnsBlocked(host: String?): Boolean {
        val h = host?.lowercase() ?: return false
        if (doh.isEmpty()) return false
        return seen.getOrPut(h) { runCatching {
            val q = java.io.ByteArrayOutputStream().apply { write(byteArrayOf(0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0)); for (l in h.split('.')) { write(l.length); write(l.toByteArray()) }; write(byteArrayOf(0, 0, 1, 0, 1)) }.toByteArray()
            val c = java.net.URL("$doh?dns=" + android.util.Base64.encodeToString(q, android.util.Base64.URL_SAFE or android.util.Base64.NO_PADDING or android.util.Base64.NO_WRAP)).openConnection() as java.net.HttpURLConnection
            c.connectTimeout = 2000; c.readTimeout = 2000; c.setRequestProperty("Accept", "application/dns-message")
            val r = c.inputStream.use { it.readBytes() }
            val rcode = r[3].toInt() and 15; val an = ((r[6].toInt() and 255) shl 8) or (r[7].toInt() and 255)
            rcode == 3 || (an > 0 && r.size >= 4 && r.takeLast(4).all { it.toInt() == 0 })
        }.getOrDefault(false) }
    }
}

/** Largest visible <video> on the page: count (to show the button), stretch it over the viewport (works without a user gesture, unlike requestFullscreen), put it back. */
private const val VIDEO_COUNT_JS = "(function(){return [].filter.call(document.querySelectorAll('video,iframe'),function(x){var r=x.getBoundingClientRect();return r.width>=(x.tagName=='IFRAME'?400:200)&&r.height>=(x.tagName=='IFRAME'?220:100)}).length})()"
private val VIDEO_FULL_JS = """
    (function() {
        var active = window.__hmpFullscreen;
        if (active) return active.mode;
        var media = Array.from(document.querySelectorAll('video,iframe'));
        media.sort(function(a, b) { return b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight });
        var selected = media[0];
        if (!selected || selected.clientWidth < 100) return 0;
        var state = {
            mode: selected.tagName === 'IFRAME' ? 2 : 1,
            video: selected.tagName === 'VIDEO' ? selected : null,
            styles: [],
            scrollX: scrollX,
            scrollY: scrollY
        };
        window.__hmpFullscreen = state;
        for (var element = selected; element; element = element.parentElement) {
            state.styles.push([element, element.getAttribute('style')]);
            if (element !== selected) {
                element.style.cssText += ';transform:none!important;overflow:visible!important;contain:none!important;filter:none!important;backdrop-filter:none!important;perspective:none!important;will-change:auto!important;container-type:normal!important;content-visibility:visible!important;clip-path:none!important;z-index:2147483647!important;';
            }
        }
        document.documentElement.style.setProperty('overflow', 'hidden', 'important');
        document.body.style.setProperty('overflow', 'hidden', 'important');
        scrollTo(0, 0);
        selected.style.cssText += ';position:fixed!important;left:0!important;top:0!important;max-width:none!important;max-height:none!important;z-index:2147483647!important;background:#000!important;object-fit:contain!important;';
        state.fit = function() {
            selected.style.setProperty('width', innerWidth + 'px', 'important');
            selected.style.setProperty('height', innerHeight + 'px', 'important');
        };
        state.fit();
        addEventListener('resize', state.fit);
        if (state.video) state.video.play().catch(function() {});
        return state.mode;
    })()
""".trimIndent()
private val VIDEO_RESTORE_JS = """
    (function() {
        var state = window.__hmpFullscreen;
        if (!state) return;
        removeEventListener('resize', state.fit);
        state.styles.forEach(function(pair) {
            if (pair[1] === null) pair[0].removeAttribute('style');
            else pair[0].setAttribute('style', pair[1]);
        });
        delete window.__hmpFullscreen;
        scrollTo(state.scrollX, state.scrollY);
    })()
""".trimIndent()

/** A plain web browser: address bar + back/forward/reload over a WebView. The remote's D-pad walks the page's links; OK follows one. Back goes back in history first. */
@OptIn(ExperimentalTvMaterial3Api::class)
@SuppressLint("SetJavaScriptEnabled")
@Composable
internal fun BrowserTab(
    browserOwner: Api.PlaybackOwner,
    page: BrowserPage,
    bookmarks: TvBookmarks,
    legacyReceiverLifecycle: Lifecycle?,
    onPlayUrl: (url: String, referer: String, title: String) -> Unit,
    onFullscreen: (Boolean) -> Unit,
) {
    var web by remember { mutableStateOf<WebView?>(null) }
    var addr by remember { mutableStateOf(page.url) }
    var tools by remember { mutableStateOf(false) }
    var canBack by remember { mutableStateOf(false) }
    var canFwd by remember { mutableStateOf(false) }
    var cursor by remember { mutableStateOf(true) } // D-pad drives a pointer (Menu switches to walking links); pushing up past the page top hands focus to the toolbar
    var ads by remember { mutableStateOf(true) }
    var scripts by remember { mutableStateOf(true) }
    var pos by remember { mutableStateOf(Offset(400f, 300f)) }
    var box by remember { mutableStateOf(IntSize(1, 1)) }
    var zoomPct by remember { mutableIntStateOf(100) } // page zoom, tracked from the WebView's own scale changes
    var videos by remember { mutableIntStateOf(0) } // large <video> elements on the page
    var custom by remember { mutableStateOf<View?>(null) } // a site's own full-screen player (e.g. YouTube's button)
    var customCb by remember { mutableStateOf<WebChromeClient.CustomViewCallback?>(null) }
    var pageFs by remember { mutableStateOf(false) } // we stretched the page's biggest video over the whole screen
    var ifr by remember { mutableStateOf(false) } // the stretched player is a foreign iframe: cannot be scripted, so the pointer clicks its own menu
    val fs = custom != null || pageFs
    LaunchedEffect(fs) { onFullscreen(fs) }
    val view = androidx.compose.ui.platform.LocalView.current
    DisposableEffect(fs) { view.keepScreenOn = fs; onDispose { view.keepScreenOn = false } } // a full-screen movie must not let the TV dim or start the screensaver
    var idle by remember { mutableStateOf(false) } // pointer fades out after a few quiet seconds while full screen
    LaunchedEffect(pos, fs) { idle = false; delay(3000); idle = true }
    DisposableEffect(Unit) { onDispose { onFullscreen(false) } }
    val ctx = LocalContext.current
    val marks = bookmarks.marks
    var panel by remember { mutableStateOf(false) }
    val found = remember { mutableStateListOf<SeenVideo>() }
    var vidPanel by remember { mutableStateOf(false) }
    var download by remember { mutableStateOf<BrowserDownload?>(null) }
    var pageTitle by remember { mutableStateOf("") }
    val topFr = remember { androidx.compose.ui.focus.FocusRequester() }
    val vidFr = remember { androidx.compose.ui.focus.FocusRequester() }
    LaunchedEffect(panel, vidPanel) { if (panel || vidPanel) { delay(80); runCatching { (if (panel) topFr else vidFr).requestFocus() } } } // a side panel takes focus when it opens, else Down would steer the page cursor
    fun closePanel() { web?.requestFocus(); panel = false; vidPanel = false } // hand focus to the page first: a focused button that vanishes drops focus to the tab bar, which opens Home
    val browserScope = rememberCoroutineScope()
    LaunchedEffect(panel) { if (panel) bookmarks.refresh() }
    LaunchedEffect(legacyReceiverLifecycle, browserOwner, web, bookmarks.synchronized) {
        val current = web ?: return@LaunchedEffect
        val lifecycle = legacyReceiverLifecycle ?: return@LaunchedEffect
        if (!bookmarks.synchronized) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                val link = try { Api.suppliedUrl(browserOwner) }
                catch (error: CancellationException) { throw error }
                catch (_: Exception) { null }
                link?.let { browserAddress(it)?.let(current::loadUrl) }
                delay(2_500)
            }
        }
    }
    fun saveMarks(updated: List<TvBookmark>) {
        browserScope.launch { bookmarks.replace(updated) }
    }
    LaunchedEffect(Unit) { withContext(Dispatchers.IO) { AdHosts.load(ctx.filesDir) }; Ads.doh = runCatching { Api.dns() }.getOrDefault("").let { if (Regex("[0-9a-f]{6}").matches(it)) "https://dns.nextdns.io/$it" else it } }
    BackHandler(enabled = canBack && !cursor) { web?.goBack() }
    BackHandler(enabled = tools && !fs) { tools = false }
    BackHandler(enabled = panel || vidPanel) { closePanel() }
    LaunchedEffect(web) { while (true) { delay(2000); web?.evaluateJavascript(VIDEO_COUNT_JS) { videos = it?.trim('"')?.toIntOrNull() ?: 0 } } }
    BackHandler(enabled = pageFs) { web?.evaluateJavascript(VIDEO_RESTORE_JS, null); pageFs = false; ifr = false }
    BackHandler(enabled = custom != null) { customCb?.onCustomViewHidden(); custom = null; customCb = null }
    fun applyZoom(w: WebView?) { w?.evaluateJavascript("document.documentElement.style.zoom=" + zoomPct / 100f, null) }
    val focusMgr = LocalFocusManager.current
    /** Drives the page's biggest (or last stretched) <video> itself, so any site's player works without reaching its own buttons. */
    fun vid(body: String, cb: (String?) -> Unit = {}) { web?.evaluateJavascript("(function(){var active=window.__hmpFullscreen,v=active&&active.video;if(!v||!v.isConnected||!v.play)v=[].slice.call(document.querySelectorAll('video')).sort(function(a,b){return b.clientWidth*b.clientHeight-a.clientWidth*a.clientHeight})[0];if(!v)return 0;$body;return 1})()", cb) }
    fun tap(x: Float, y: Float) { web?.let { w -> val t = SystemClock.uptimeMillis()
        for (a in intArrayOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) MotionEvent.obtain(t, t + 40, a, x, y, 0).also { w.dispatchTouchEvent(it); it.recycle() } } }
    fun toggle() = vid("if(v.paused)v.play();else v.pause()") { if (it != "1") tap(box.width / 2f, box.height / 2f) } // a video in a foreign iframe cannot be scripted: press its middle instead
    fun seek(d: Int) = vid("v.currentTime=Math.max(0,v.currentTime+($d))") { if (it != "1") { val c = if (d < 0) android.view.KeyEvent.KEYCODE_DPAD_LEFT else android.view.KeyEvent.KEYCODE_DPAD_RIGHT; web?.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, c)); web?.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_UP, c)) } } // foreign iframe player: its own arrow-key seek
    fun speed(d: Int) = vid("var r=[0.5,0.75,1,1.25,1.5,2],i=r.indexOf(v.playbackRate);if(i<0)i=2;v.playbackRate=r[Math.max(0,Math.min(5,i+($d)))]")
    fun goFull() { web?.requestFocus(); web?.evaluateJavascript(VIDEO_FULL_JS) { if (it == "1") { pageFs = true } else if (it == "2") { pageFs = true; ifr = true; cursor = true } else tap(box.width / 2f, box.height / 2f) } } // no video found: click the page's own play button
    var st by remember { mutableStateOf(listOf(0.0, 0.0, 1.0, 1.0)) } // the stretched video's time, length, paused, speed
    var ctl by remember { mutableIntStateOf(0) }; var showCtl by remember { mutableStateOf(false) } // control bar shows for a few seconds after any key
    LaunchedEffect(ctl) { if (ctl > 0) { showCtl = true; delay(4000); showCtl = false } }
    LaunchedEffect(showCtl) { while (showCtl) { web?.evaluateJavascript("(function(){var active=window.__hmpFullscreen,v=active&&active.video;return v&&v.play?[v.currentTime,Number.isFinite(v.duration)?v.duration:0,v.paused?1:0,v.playbackRate].join():''})()") { r -> r?.trim('"')?.split(',')?.mapNotNull { it.toDoubleOrNull() }?.takeIf { it.size == 4 }?.let { st = it } }; delay(500) } }
    fun zoom(f: Float) { zoomPct = if (f == 0f) 100 else (zoomPct * f).toInt().coerceIn(30, 300); applyZoom(web) }
    Column(Modifier.fillMaxSize()) {
        if (!fs) {
            val scheme = MaterialTheme.colorScheme
            fun navigate() {
                val value = addr.trim()
                if (value.isNotEmpty()) browserAddress(toUrl(value))?.let { web?.loadUrl(it); web?.requestFocus() }
            }
            Row(Modifier.fillMaxWidth().padding(horizontal = TvDesign.gutter, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                BrowserControl("←", "Back", canBack) { web?.goBack() }
                BrowserControl("→", "Forward", canFwd) { web?.goForward() }
                BrowserControl("⟳", "Reload") { web?.reload() }
                TvTextField(addr, { addr = it.take(2000) }, Modifier.weight(1f)
                    .semantics { contentDescription = "Address or search" }
                    .background(scheme.surfaceVariant, RoundedCornerShape(TvDesign.radius)).padding(11.dp),
                    singleLine = true, textStyle = TextStyle(color = scheme.onSurface, fontSize = 15.sp),
                    cursorBrush = SolidColor(scheme.primary),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                    keyboardActions = KeyboardActions(onGo = { navigate() }))
                BrowserControl("Go", "Open address or search", addr.isNotBlank(), ::navigate)
                if (found.isNotEmpty()) Pill("Videos  " + found.size, vidPanel) { vidPanel = !vidPanel; panel = false }
                Pill("Bookmarks", panel) { panel = !panel; vidPanel = false }
                Pill("Tools", tools) { tools = !tools }
                BrowserControl("⛶", if (videos > 0) "Full screen video" else "Full screen") { goFull() }
            }
            if (tools) Row(Modifier.fillMaxWidth().padding(start = TvDesign.gutter, end = TvDesign.gutter, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Pill(if (cursor) "Pointer on" else "Pointer off", cursor) {
                    cursor = !cursor
                    if (cursor) { tools = false; web?.requestFocus() }
                }
                Pill(if (ads) "Shield on" else "Shield off", ads) {
                    ads = !ads
                    (ctx as? android.app.Activity)?.let { saveBrowserShield(it, web?.url, ads) }
                    web?.reload()
                }
                Pill(if (scripts) "JavaScript on" else "JavaScript off", scripts) {
                    scripts = !scripts
                    (ctx as? android.app.Activity)?.let { saveBrowserScripts(it, web?.url, scripts) }
                    web?.settings?.javaScriptEnabled = scripts
                    web?.reload()
                }
                BrowserControl("−", "Zoom out") { zoom(1f / 1.15f) }
                Pill(zoomPct.toString() + "%") { zoom(0f) }
                BrowserControl("+", "Zoom in") { zoom(1.15f) }
            }
        }
        Box(Modifier.fillMaxSize().onSizeChanged { box = it }.onPreviewKeyEvent { e ->
            val k = e.key
            if (k == Key.MediaPlayPause || k == Key.MediaPlay || k == Key.MediaPause) { if (e.type == KeyEventType.KeyUp) toggle(); true }
            else if (k == Key.MediaFastForward || k == Key.MediaRewind || k == Key.MediaStepForward || k == Key.MediaStepBackward) { if (e.type == KeyEventType.KeyDown) seek(if (k == Key.MediaFastForward || k == Key.MediaStepForward) 10 else -10); true }
            else if (!fs && web?.hasFocus() != true) false
            else if (fs && !ifr && k in listOf(Key.DirectionUp, Key.DirectionDown, Key.DirectionLeft, Key.DirectionRight, Key.DirectionCenter, Key.Enter)) { // video mode: the D-pad is a remote for the video
                if (e.type == KeyEventType.KeyDown) ctl++
                if (k == Key.DirectionCenter || k == Key.Enter) { if (e.type == KeyEventType.KeyUp) toggle() }
                else if (e.type == KeyEventType.KeyDown) when (k) { Key.DirectionLeft -> seek(-10); Key.DirectionRight -> seek(10); Key.DirectionUp -> speed(1); else -> speed(-1) }
                true
            }
            else if (e.type == KeyEventType.KeyUp && k == Key.ZoomIn) { zoom(1.15f); true }
            else if (e.type == KeyEventType.KeyUp && k == Key.ZoomOut) { zoom(1f / 1.15f); true }
            else
            if (e.type == KeyEventType.KeyUp && k == Key.Menu) { cursor = !cursor; true }
            else if (!cursor || k !in listOf(Key.DirectionUp, Key.DirectionDown, Key.DirectionLeft, Key.DirectionRight, Key.DirectionCenter, Key.Enter)) false
            else if (k == Key.DirectionCenter || k == Key.Enter) {
                if (e.type == KeyEventType.KeyUp) { val dn = ctx.resources.displayMetrics.density
                    if (videos > 0 && !fs && kotlin.math.abs(pos.x - box.width / 2f) < 80 * dn && pos.y < 64 * dn) goFull() else tap(pos.x, pos.y) } // the FULLSCREEN pill is a Compose button; the pointer presses it by position
                true
            } else {
                if (e.type == KeyEventType.KeyDown) {
                    val step = (16 + e.nativeKeyEvent.repeatCount * 6).coerceAtMost(70).toFloat()
                    val d = when (k) { Key.DirectionUp -> Offset(0f, -step); Key.DirectionDown -> Offset(0f, step); Key.DirectionLeft -> Offset(-step, 0f); else -> Offset(step, 0f) }
                    val n = pos + d
                    if (d.y < 0f && n.y < 24f && (web?.scrollY ?: 0) == 0) { focusMgr.moveFocus(FocusDirection.Up); return@onPreviewKeyEvent true }
                    if (d.y != 0f && (n.y < 24f || n.y > box.height - 24f)) web?.scrollBy(0, (d.y * 3).toInt()) // pushing against the top/bottom edge scrolls the page
                    pos = Offset(n.x.coerceIn(0f, box.width - 1f), n.y.coerceIn(0f, box.height - 1f))
                    web?.let { w -> val t = SystemClock.uptimeMillis() // hover, so players that show their controls on mouse-move wake up
                        MotionEvent.obtain(t, t, MotionEvent.ACTION_HOVER_MOVE, pos.x, pos.y, 0).also { m -> m.source = InputDevice.SOURCE_MOUSE; w.dispatchGenericMotionEvent(m); m.recycle() } }
                }
                true
            }
        }) {
        AndroidView(factory = { c -> WebView(c).apply {
            (ctx as? android.app.Activity)?.let { configureExternalBrowser(this, it) }
            setDownloadListener { url, agent, disposition, mime, length ->
                if (download == null) {
                    panel = false
                    vidPanel = false
                    download = BrowserDownload(this, url.orEmpty(), agent, disposition, mime, length)
                }
            }
            settings.javaScriptEnabled = true; settings.domStorageEnabled = true; settings.mediaPlaybackRequiresUserGesture = false
            settings.setSupportZoom(true); settings.builtInZoomControls = true; settings.displayZoomControls = false
            settings.loadWithOverviewMode = true; settings.useWideViewPort = true
            settings.userAgentString = settings.userAgentString.replace("; wv", "").replace(Regex(" Version/[0-9.]+"), "") // look like a full browser, as Firefox TV did; "wv" makes some sites serve a degraded page
            isFocusable = true; isFocusableInTouchMode = true
            if (ctx.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true) // debuggable builds only
            webChromeClient = object : WebChromeClient() {
                override fun onShowCustomView(v: View, cb: CustomViewCallback) { custom = v; customCb = cb }
                override fun onHideCustomView() { custom = null; customCb = null }
                override fun onReceivedTitle(v: WebView, t: String?) { pageTitle = t ?: "" }
                override fun onPermissionRequest(request: android.webkit.PermissionRequest?) {
                    val activity = ctx as? android.app.Activity
                    if (activity == null) request?.deny()
                    else activity.runOnUiThread { protectedPlayback(activity, request) }
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                    request.isForMainFrame && browserAddress(request.url.toString(), view.url, ads, request.isRedirect) == null
                override fun shouldInterceptRequest(v: WebView, r: WebResourceRequest): WebResourceResponse? {
                    val u = r.url.toString()
                    if (MEDIA.containsMatchIn(u) && found.none { it.url == u }) found.add(SeenVideo(u, r.requestHeaders["Referer"] ?: page.url)) // the player iframe's own address is what the stream host expects as Referer
                    val blk = ads && (browserResourceBlocked(u, r.isForMainFrame) || Ads.dnsBlocked(r.url.host))
                    return if (blk) WebResourceResponse("text/plain", "utf-8", java.io.ByteArrayInputStream(ByteArray(0))) else null
                }
                // JavaScript off is per site, and only counts if set before the document runs
                override fun onPageStarted(v: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                    scripts = (ctx as? android.app.Activity)?.let { browserScripts(it, url) } ?: true
                    v.settings.javaScriptEnabled = scripts
                }
                override fun onPageFinished(v: WebView, url: String?) { if (zoomPct != 100) applyZoom(v); if (ads && scripts) hideAdBoxes(v) }
                override fun doUpdateVisitedHistory(v: WebView, url: String, isReload: Boolean) { if (url != page.url) found.clear()
                    page.url = url; addr = url; canBack = v.canGoBack(); canFwd = v.canGoForward()
                    ads = (ctx as? android.app.Activity)?.let { browserShield(it, url) } ?: true }
            }
            loadUrl(page.url); web = this
        } }, modifier = Modifier.fillMaxSize(), onRelease = { it.destroy() })
        custom?.let { v -> AndroidView(factory = { (v.parent as? ViewGroup)?.removeView(v); v }, modifier = Modifier.fillMaxSize()) }
        if (panel && !fs) Column(Modifier.align(Alignment.CenterEnd).fillMaxHeight().width(340.dp).background(Color(0xEE111111)).padding(12.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("Bookmarks", fontSize = 20.sp)
            val here = web?.url?.let { browserAddress(it) }
            val savedHere = marks.any { it.u == here }
            if (here != null && bookmarks.editable) {
                Button(onClick = {
                    val title = web?.title?.takeIf { it.isNotBlank() } ?: here
                    saveMarks(if (savedHere) marks.filter { it.u != here } else marks + TvBookmark(title.take(200), here))
                }, modifier = Modifier.fillMaxWidth().focusRequester(topFr)) {
                    Text(if (savedHere) "★ Remove this page" else "＋ Bookmark this page")
                }
            } else {
                Button(onClick = { browserScope.launch { bookmarks.refresh() } },
                    modifier = Modifier.fillMaxWidth().focusRequester(topFr)) { Text("Reload bookmarks") }
            }
            if (bookmarks.message.isNotEmpty()) Text(bookmarks.message)
            if (marks.isEmpty()) Text("No bookmarks yet", color = Color.Gray)
            for (mark in marks) Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Button(onClick = { browserAddress(mark.u)?.let { web?.loadUrl(it) }; closePanel() }, modifier = Modifier.weight(1f)) {
                    Text(mark.t.ifBlank { mark.u }, maxLines = 1)
                }
                if (bookmarks.editable) Button(onClick = { runCatching { topFr.requestFocus() }; saveMarks(marks - mark) },
                    enabled = !bookmarks.busy) { Text("✕") }
            }
        }
        if (vidPanel && !fs) Column(Modifier.align(Alignment.CenterEnd).fillMaxHeight().width(420.dp).background(Color(0xEE111111)).padding(12.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("Detected videos", fontSize = 20.sp)
            for ((n, f) in found.withIndex()) Button(onClick = { closePanel(); goFull() }, modifier = Modifier.fillMaxWidth().then(if (n == 0) Modifier.focusRequester(vidFr) else Modifier)) { Text(pageTitle.ifBlank { "Video" } + "  ·  " + (MEDIA.find(f.url)?.groupValues?.get(1)?.uppercase() ?: ""), maxLines = 1) }
        }
        download?.let { request ->
            key(request) {
                BrowserDownloadDialog(request) {
                    download = null
                    web?.post { web?.requestFocus() }
                }
            }
        }
        if (videos > 0 && !fs && !panel && !vidPanel) Button(onClick = { goFull() }, modifier = Modifier.align(Alignment.TopCenter).padding(top = 12.dp)) { Text("FULLSCREEN ⛶") } // as BrowseHere: a pill over the video, reached with Down from the toolbar
        if (fs && showCtl && custom == null && st[1] > 0) Column(Modifier.align(Alignment.BottomCenter).fillMaxWidth().background(Color(0xCC000000)).padding(horizontal = 40.dp, vertical = 20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            fun t(x: Double) = x.toLong().let { s -> if (s >= 3600) "%d:%02d:%02d".format(s / 3600, s / 60 % 60, s % 60) else "%d:%02d".format(s / 60, s % 60) }
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                Text(t(st[0]))
                Box(Modifier.weight(1f).height(6.dp).background(Color(0xFF555555))) { Box(Modifier.fillMaxWidth(if (st[1] > 0) (st[0] / st[1]).toFloat().coerceIn(0f, 1f) else 0f).fillMaxHeight().background(Color(0xFFE50914))) }
                Text(t(st[1]))
            }
            Text((if (st[2] == 1.0) "▶ OK" else "⏸ OK") + "      ◀ ▶  10 s      ▲ ▼  speed ${st[3]}x      Back  exit", Modifier.align(Alignment.CenterHorizontally), color = Color.LightGray)
        }
        if (cursor && (!fs || (ifr && !idle))) Box(Modifier.offset { androidx.compose.ui.unit.IntOffset(pos.x.toInt() - 14, pos.y.toInt() - 14) }.size(28.dp).background(Color(0x66E50914), CircleShape).border(3.dp, Color.White, CircleShape))
        }
    }
}

/** Plays a video address the browser found, in the TV's own player (D-pad seek, proper controls). */
@Composable
fun WebPlayer(url: String, referer: String, title: String) {
    val ctx = LocalContext.current
    val player = remember {
        val http = androidx.media3.datasource.DefaultHttpDataSource.Factory().setAllowCrossProtocolRedirects(true)
            .setUserAgent(android.webkit.WebSettings.getDefaultUserAgent(ctx))
            .setDefaultRequestProperties(listOfNotNull("Referer" to referer, "Origin" to java.net.URI(referer).let { u -> "${u.scheme}://${u.host}" }, android.webkit.CookieManager.getInstance().getCookie(url)?.let { "Cookie" to it }).toMap())
        androidx.media3.exoplayer.ExoPlayer.Builder(ctx).setMediaSourceFactory(androidx.media3.exoplayer.source.DefaultMediaSourceFactory(http)).setSeekBackIncrementMs(10_000).setSeekForwardIncrementMs(10_000).build()
    }
    var err by remember { mutableStateOf("") }
    DisposableEffect(player) {
        player.setMediaItem(androidx.media3.common.MediaItem.fromUri(url)); player.prepare(); player.playWhenReady = true
        val l = object : androidx.media3.common.Player.Listener { override fun onPlayerError(e: androidx.media3.common.PlaybackException) { err = "Can't play this video (${e.errorCodeName})." } }
        player.addListener(l)
        onDispose { player.removeListener(l); player.release() }
    }
    Box(Modifier.fillMaxSize()) {
        AndroidView(factory = { c -> androidx.media3.ui.PlayerView(c).apply { this.player = player; useController = true; controllerShowTimeoutMs = 5000; isFocusable = true; post { requestFocus() } } }, modifier = Modifier.fillMaxSize())
        Text(title, Modifier.align(Alignment.TopStart).padding(48.dp, 24.dp), fontSize = 20.sp, maxLines = 1)
        if (err.isNotEmpty()) Text(err, Modifier.align(Alignment.Center).padding(48.dp))
    }
}

@Composable
private fun BrowserControl(label: String, description: String, enabled: Boolean = true, onClick: () -> Unit) {
    Button(onClick = onClick, enabled = enabled, contentPadding = PaddingValues(0.dp),
        modifier = Modifier.size(42.dp, 38.dp).semantics { contentDescription = description }) {
        Text(label, fontSize = 17.sp)
    }
}
