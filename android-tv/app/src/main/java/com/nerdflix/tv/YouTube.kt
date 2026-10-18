package com.nerdflix.tv

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.itemsIndexed
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.MergingMediaSource
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.PlayerView
import androidx.tv.material3.Button
import androidx.tv.material3.Card
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import coil.compose.AsyncImage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.RequestBody.Companion.toRequestBody
import org.schabi.newpipe.extractor.NewPipe
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.downloader.Downloader
import org.schabi.newpipe.extractor.downloader.Request
import org.schabi.newpipe.extractor.downloader.Response
import org.schabi.newpipe.extractor.exceptions.ReCaptchaException
import org.schabi.newpipe.extractor.search.SearchInfo
import org.schabi.newpipe.extractor.stream.StreamInfo
import org.schabi.newpipe.extractor.stream.StreamInfoItem
import org.schabi.newpipe.extractor.stream.StreamType
import java.util.concurrent.TimeUnit

private const val UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0"

/** NewPipeExtractor's HTTP hook. */
private object YtDownloader : Downloader() {
    private val client = OkHttpClient.Builder().readTimeout(30, TimeUnit.SECONDS).build()
    override fun execute(request: Request): Response {
        val b = okhttp3.Request.Builder().url(request.url()).header("User-Agent", UA)
        request.headers().forEach { (k, vs) -> b.removeHeader(k); vs.forEach { b.addHeader(k, it) } }
        val data = request.dataToSend()
        b.method(request.httpMethod(), data?.toRequestBody() ?: if (request.httpMethod() == "POST") ByteArray(0).toRequestBody() else null)
        client.newCall(b.build()).execute().use { r ->
            if (r.code == 429) throw ReCaptchaException("YouTube asked for a captcha", request.url())
            return Response(r.code, r.message, r.headers.toMultimap(), r.body?.string(), r.request.url.toString())
        }
    }
}

private object Yt {
    private var ready = false
    @Synchronized fun init() { if (!ready) { NewPipe.init(YtDownloader); ready = true } }
    suspend fun search(q: String): List<StreamInfoItem> = withContext(Dispatchers.IO) {
        init(); val s = ServiceList.YouTube
        SearchInfo.getInfo(s, s.searchQHFactory.fromQuery(q, listOf("videos"), "")).relatedItems.filterIsInstance<StreamInfoItem>()
    }
    suspend fun info(url: String): StreamInfo = withContext(Dispatchers.IO) { init(); StreamInfo.getInfo(ServiceList.YouTube, url) }
}

/** Search YouTube and play. ponytail: no account yet (sign-in is the next step); no channels or playlists. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun YouTubeTab(onPlay: (String, String) -> Unit) {
    var q by remember { mutableStateOf("") }
    var results by remember { mutableStateOf<List<YtCard>>(emptyList()) }
    val ctx = androidx.compose.ui.platform.LocalContext.current
    var signed by remember { mutableStateOf(YtAuth.signedIn(ctx)) }
    var code by remember { mutableStateOf<YtCode?>(null) }
    var msg by remember { mutableStateOf("Search YouTube with the box above. Press OK in it to type.") }
    val scope = rememberCoroutineScope()
    val fm = LocalFocusManager.current
    fun go() {
        if (q.isBlank()) return
        msg = "Searching…"
        scope.launch {
            runCatching { Yt.search(q) }
                .onSuccess { r -> results = r.map { v -> YtCard(v.url, v.name, v.thumbnails.firstOrNull()?.url, listOfNotNull(v.uploaderName, if (v.streamType == StreamType.LIVE_STREAM) "LIVE" else v.duration.takeIf { it > 0 }?.let { "%d:%02d".format(it / 60, it % 60) }).joinToString(" · ")) }; msg = if (r.isEmpty()) "Nothing found." else "" }
                .onFailure { msg = "Search failed (${it.message})." }
        }
    }
    fun feed(id: String) {
        msg = "Loading…"
        scope.launch { runCatching { YtAuth.browse(ctx, id) }.onSuccess { results = it; msg = if (it.isEmpty()) "Nothing here." else "" }.onFailure { signed = YtAuth.signedIn(ctx); msg = "Couldn't load (${it.message})." } }
    }
    fun signIn() {
        scope.launch {
            runCatching { YtAuth.start() }.onSuccess { c ->
                code = c
                val ok = runCatching { YtAuth.finish(ctx, c) }.getOrDefault(false)
                code = null; signed = ok
                if (ok) feed("FEsubscriptions") else msg = "Sign-in did not finish."
            }.onFailure { msg = "Can't start sign-in (${it.message})." }
        }
    }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.padding(horizontal = 48.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (signed) {
                Button(onClick = { feed("FEsubscriptions") }) { Text("Subscriptions", fontSize = 13.sp) }
                Button(onClick = { feed("FEwhat_to_watch") }) { Text("Home", fontSize = 13.sp) }
                Button(onClick = { feed("FEhistory") }) { Text("History", fontSize = 13.sp) }
                Button(onClick = { YtAuth.signOut(ctx); signed = false; results = emptyList() }) { Text("Sign out", fontSize = 13.sp) }
            } else Button(onClick = { signIn() }) { Text("Sign in to YouTube", fontSize = 13.sp) }
        }
        code?.let { Text("On your phone open ${it.url} and enter  ${it.user}", Modifier.padding(horizontal = 48.dp, vertical = 8.dp), fontSize = 20.sp) }
        BasicTextField(q, { q = it }, Modifier.padding(horizontal = 48.dp, vertical = 8.dp).fillMaxWidth().onPreviewKeyEvent { e -> if (e.type == KeyEventType.KeyDown && e.key == Key.DirectionDown) { fm.moveFocus(FocusDirection.Down); true } else false }.background(Color(0xFF222222)).padding(12.dp), singleLine = true,
            textStyle = TextStyle(color = Color.White, fontSize = 18.sp), cursorBrush = SolidColor(Color.White),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search), keyboardActions = KeyboardActions(onSearch = { go(); fm.moveFocus(FocusDirection.Down) }))
        if (msg.isNotEmpty()) Text(msg, Modifier.padding(horizontal = 48.dp), color = Color(0xFFAAAAAA))
        LazyVerticalGrid(GridCells.Adaptive(260.dp), Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(16.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
            itemsIndexed(results, key = { i, v -> "$i${v.url}" }) { _, v ->
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Card(onClick = { onPlay(v.url, v.name) }, modifier = Modifier.fillMaxWidth().aspectRatio(16f / 9f)) {
                        AsyncImage(v.thumb, v.name, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                    }
                    Text(v.name, fontSize = 13.sp, maxLines = 2, color = Color(0xFFDDDDDD))
                    Text(v.sub, fontSize = 11.sp, maxLines = 1, color = Color(0xFF888888))
                }
            }
        }
    }
}

/** Plays one YouTube video: best H.264 video (up to 1080p) merged with the best AAC audio; live streams use HLS. */
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun YtPlayer(url: String, title: String) {
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val player = remember { ExoPlayer.Builder(ctx).setSeekBackIncrementMs(10_000).setSeekForwardIncrementMs(10_000).build() }
    var err by remember { mutableStateOf("") }
    var view by remember { mutableStateOf<PlayerView?>(null) }
    LaunchedEffect(url) {
        runCatching {
            val i = Yt.info(url)
            val http = DefaultHttpDataSource.Factory().setUserAgent(UA).setAllowCrossProtocolRedirects(true)
            if (i.streamType == StreamType.LIVE_STREAM && i.hlsUrl.isNotEmpty()) {
                player.setMediaSource(HlsMediaSource.Factory(http).createMediaSource(MediaItem.fromUri(i.hlsUrl)))
            } else {
                val v = i.videoOnlyStreams.filter { it.height <= 1080 && (it.codec ?: "").startsWith("avc1") }.maxByOrNull { it.height }
                val a = i.audioStreams.filter { (it.codec ?: "").startsWith("mp4a") }.maxByOrNull { it.averageBitrate } ?: i.audioStreams.maxByOrNull { it.averageBitrate }
                val pf = ProgressiveMediaSource.Factory(http)
                if (v != null && a != null) player.setMediaSource(MergingMediaSource(pf.createMediaSource(MediaItem.fromUri(v.content)), pf.createMediaSource(MediaItem.fromUri(a.content))))
                else player.setMediaSource(pf.createMediaSource(MediaItem.fromUri((i.videoStreams.maxByOrNull { it.height } ?: error("no playable stream")).content)))
            }
            player.prepare(); player.playWhenReady = true
        }.onFailure { err = "Can't play this (${it.message})." }
    }
    DisposableEffect(player) {
        val l = object : Player.Listener {
            override fun onPlayerError(e: androidx.media3.common.PlaybackException) { err = "Playback failed (${e.errorCodeName})." }
            override fun onIsPlayingChanged(p: Boolean) { view?.keepScreenOn = p }
        }
        player.addListener(l)
        onDispose { player.removeListener(l); player.release() }
    }
    Box(Modifier.fillMaxSize()) {
        AndroidView(factory = { c -> PlayerView(c).apply { this.player = player; useController = true; controllerShowTimeoutMs = 5000; isFocusable = true; view = this; post { requestFocus() } } }, modifier = Modifier.fillMaxSize())
        Text(title, Modifier.align(Alignment.TopStart).padding(48.dp, 24.dp), fontSize = 20.sp, maxLines = 1)
        if (err.isNotEmpty()) Text(err, Modifier.align(Alignment.Center).padding(48.dp))
    }
}
