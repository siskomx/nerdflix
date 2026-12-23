package com.nerdflix.tv

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.horizontalScroll
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.layout.ContentScale
import coil.compose.AsyncImage
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.nativeKeyCode
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.Player
import androidx.media3.common.Tracks
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.ui.PlayerView
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import androidx.tv.material3.MaterialTheme
import com.google.android.gms.cast.framework.CastSession
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The viewer's last explicit picks, kept for the app session so the next episode starts the same way. */
private object Picks { var subOff = false; var subLang: String? = null; var audioLang: String? = null }

private class ReceiverPlayback(
    val name: String,
    val session: CastSession,
    val sid: String?,
    private val timeline: CastTimeline,
) {
    private var lastPosition = timeline.position(null)
    fun position(): Double {
        session.remoteMediaClient?.takeIf { it.hasMediaSession() }?.let {
            lastPosition = timeline.position(it.approximateStreamPosition)
        }
        return lastPosition
    }
}

/**
 * Asks the server how to play the file (direct or HLS), plays it, resumes from the saved position and saves progress every 10 s.
 * Menu key (or Up/Down while the controls are hidden is left to Media3) opens subtitles/audio. ponytail: picking either asks the server
 * for a fresh playback at the current position; a cheaper in-place track switch can come later.
 */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun PlayerScreen(item: Item, onExit: () -> Unit, onZap: (Int) -> Unit = {},
    chans: List<LiveChannel> = emptyList(), recent: List<Int> = emptyList(),
    onNumber: suspend (String) -> Boolean = { false }, onPick: (LiveChannel) -> Unit = {},
    navigation: LiveZap = LiveZap(), favs: Set<String> = emptySet(), zapMode: String = "All",
    onFav: () -> Unit = {}, onZapMode: () -> Unit = {}, onNext: (Item) -> Unit = {},
    queue: List<Item> = emptyList(), queueNext: (Item) -> Item? = { null }, hidden: Boolean = false, onMini: () -> Unit = {},
    receiver: TvReceiver? = null,
    onProgressSettled: () -> Unit = {}, profileAutoSkip: Boolean? = null, onProfileLook: (TvLook) -> Unit = {},
) {
    val ctx = LocalContext.current
    val accent = MaterialTheme.colorScheme.primary
    var error by remember { mutableStateOf("") }
    val owner = remember { Api.playbackOwner(item) }
    val channelsById = remember(chans) { chans.associateBy { it.id } }
    val localRecent = if (item.type == "live" && item.overview != "radio") LiveHistory.ids(ctx, owner) else emptyList()
    val player = remember { ExoPlayer.Builder(ctx).setSeekBackIncrementMs(10_000).setSeekForwardIncrementMs(10_000).build() }
    var sid by remember { mutableStateOf<String?>(null) }
    var pb by remember { mutableStateOf<Playback?>(null) }
    var base by remember { mutableDoubleStateOf(0.0) } // seconds the current HLS session starts at
    var chose by remember { mutableStateOf(false) } // a subtitle choice exists (viewer's or applied); the server's suggestion is only used before that
    var subIdx by remember { mutableIntStateOf(-1) }
    var bitmapSub by remember { mutableStateOf<Int?>(null) }
    var audioIdx by remember { mutableStateOf<Int?>(null) }
    var liveSub by remember { mutableStateOf<Int?>(null) } // live: picture subtitle stream burned into the transcode
    var menu by remember { mutableStateOf(false) }
    var flash by remember { mutableStateOf("") } // a short message at the top
    var fit by remember { mutableIntStateOf(androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_FIT) }
    var zoom by remember { mutableFloatStateOf(1f) }
    var routes by remember { mutableStateOf<List<androidx.mediarouter.media.MediaRouter.RouteInfo>>(emptyList()) }
    var cast by remember { mutableStateOf<ReceiverPlayback?>(null) }
    var tvConnect by remember { mutableStateOf<TvConnectPlayback?>(null) }
    var connectDevices by remember { mutableStateOf<List<TvConnectDevice>>(emptyList()) }
    var connectOwner by remember { mutableStateOf(owner) }
    var connectMessage by remember { mutableStateOf("") }
    var connectBusy by remember { mutableStateOf(false) }
    var connectingCast by remember { mutableStateOf(false) }
    var speed by remember { mutableFloatStateOf(1f) }
    var chapters by remember { mutableStateOf<List<Chapter>>(emptyList()) }
    var sheet by remember { mutableStateOf<android.graphics.Bitmap?>(null) }
    var tp by remember { mutableStateOf<Trickplay?>(null) }
    var force by remember { mutableStateOf(false) } // set after a decoder error: the server then transcodes
    var view by remember { mutableStateOf<PlayerView?>(null) }
    val exitPlayer by rememberUpdatedState(onExit)
    val minimizePlayer by rememberUpdatedState(onMini)
    var seekable by remember(player) { mutableStateOf(player.isCurrentMediaItemSeekable) }
    var ctrl by remember { mutableStateOf(false) } // the on-screen controller is showing
    var scrub by remember { mutableStateOf<Long?>(null) } // seconds under the seek-bar handle while scrubbing
    val live = item.type == "live"
    val webVideo = item.type == "web"
    var mirror by remember(item.id) { mutableIntStateOf(item.webMirror) }
    val radio = live && item.overview == "radio"
    val vizPrefs = remember { ctx.getSharedPreferences("hmp", 0) }
    var vizStyle by remember { mutableStateOf(vizPrefs.getString("viz_style", "auto") ?: "auto") }
    val isAudio = radio || item.type == "audio" || item.type == "track"
    var heard by remember(item.id) { mutableStateOf<String?>(null) } // radio "now playing" from the stream's own metadata
    LaunchedEffect(item.id) { while (radio) { heard = runCatching { Api.nowPlaying(-item.id, owner) }.getOrNull(); delay(15_000) } }
    val scope = rememberCoroutineScope()
    var trackPanel by remember { mutableStateOf<String?>(null) }
    val audioOption = remember { androidx.compose.ui.focus.FocusRequester() }
    val firstOption = remember { androidx.compose.ui.focus.FocusRequester() }
    LaunchedEffect(menu, pb, cast, tvConnect?.device, trackPanel) {
        if (!menu) trackPanel = null
        else if (pb != null) {
            delay(100)
            val focus = if (trackPanel == "audio") audioOption else firstOption
            runCatching { focus.requestFocus() }
        }
    } // the player view holds focus otherwise

    // YouTube-style: paused for a moment -> a row of "More like this" on top; Up from the controls moves into it.
    var similar by remember { mutableStateOf<List<Item>>(emptyList()) }
    var paused by remember { mutableStateOf(false) }
    var recs by remember { mutableStateOf(false) }
    LaunchedEffect(item.id) { similar = if (live || item.type !in listOf("movie", "episode")) emptyList() else runCatching { Api.movie(item.id, owner).similar.map(owner::item) }.getOrDefault(emptyList()) }
    DisposableEffect(player) {
        val listener = object : Player.Listener {
            override fun onTracksChanged(tracks: Tracks) {
                val playback = pb?.takeIf { it.mode == "direct" && it.audio.size > 1 } ?: return
                val groups = tracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }
                if (groups.size != playback.audio.size) return
                val selected = playback.audio.indexOfFirst { it.index == playback.audioIndex }
                val group = groups.getOrNull(selected) ?: return
                if (group.isSelected || !group.isTrackSupported(0)) return
                player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
                    .setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, 0))
                    .build()
            }
        }
        player.addListener(listener)
        onDispose { player.removeListener(listener) }
    }
    DisposableEffect(item.id) {
        val l = object : Player.Listener { override fun onPlayWhenReadyChanged(w: Boolean, r: Int) { paused = !w } }
        player.addListener(l); onDispose { player.removeListener(l) }
    }
    LaunchedEffect(paused, similar) { recs = false; if (paused && similar.isNotEmpty()) { delay(1500); recs = true } }
    if (recs && !menu) BackHandler { recs = false }

    suspend fun load(pos: Double) {
        if (cast != null || tvConnect != null) return
        try {
            var offlineDirect = false
            var p = when {
                live -> try {
                    Api.livePlayback(-item.id, sid, audioIdx, liveSub, direct = radio && !force, owner = owner)
                } catch (error: java.io.IOException) {
                    if (force || !offlineLiveFailure(error)) throw error
                    val url = Api.offlineStream(owner, radio, -item.id) ?: throw error
                    offlineDirect = true
                    Playback("direct", url)
                }
                webVideo -> Api.webPlayback(owner, item.id, mirror, pos, sid, audioIdx).also {
                    mirror = it.server ?: mirror
                    audioIdx = it.audioIndex
                }
                else -> Api.playback(item.id, pos, audioIdx, force, bitmapSub, owner)
            }
            if (!live && !webVideo && audioIdx == null && !chose) { // same audio language as the viewer last picked, if this file has it
                val want = Picks.audioLang?.let { l -> p.audio.firstOrNull { it.lang == l } }
                if (want != null && want.index != p.audioIndex) { audioIdx = want.index; p = Api.playback(item.id, pos, audioIdx, force, bitmapSub, owner) }
            }
            if (!live && !chose) { // otherwise the server's language policy suggestion, unless the viewer turned subtitles off earlier
                subIdx = if (Picks.subOff) -1 else Picks.subLang?.let { l -> p.subtitles.firstOrNull { it.lang == l }?.index } ?: p.subtitleIndex ?: -1
                chose = true
            }
            sid?.let { old -> runCatching { Api.stopSession(owner, old) } }
            sid = p.sid
            pb = null
            player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
                .clearOverridesOfType(C.TRACK_TYPE_AUDIO).build()
            base = if (p.sid != null) p.start ?: pos else 0.0
            val mediaUrl = if (live && p.mode == "direct" && p.sid == null) {
                val stream = java.net.URI(p.url)
                if (stream.isAbsolute) {
                    require(stream.scheme in setOf("http", "https") && stream.host != null && stream.userInfo == null)
                    p.url // Media3 opens the station stream without server credentials.
                } else owner.absolute(p.url)
            } else owner.absolute(p.url)
            val mi = MediaItem.Builder().setUri(mediaUrl)
            val subtitle = p.subtitles.firstOrNull { it.index == subIdx }?.url
            if (subtitle != null) {
                val track = MediaItem.SubtitleConfiguration.Builder(android.net.Uri.parse(owner.absolute(subtitle)))
                    .setId(EXTERNAL_WEBVTT_ID)
                    .setMimeType(MimeTypes.TEXT_VTT)
                    .setSelectionFlags(androidx.media3.common.C.SELECTION_FLAG_DEFAULT)
                    .build()
                mi.setSubtitleConfigurations(listOf(track))
            }
            val mediaItem = mi.build()
            val shiftText = subtitle != null && p.mode == "hls" && base > 0.0
            val burnPictures = !live && p.mode == "hls" && bitmapSub != null
            if (shiftText || burnPictures || offlineDirect) {
                val factory = DefaultMediaSourceFactory(ctx)
                if (offlineDirect) factory.setDataSourceFactory(OkHttpDataSource.Factory(offlineLiveClient))
                if (shiftText) factory.setSubtitleParserFactory(HlsSubtitleParserFactory((base * 1_000_000).toLong()))
                if (burnPictures) {
                    val http = DefaultHttpDataSource.Factory().setReadTimeoutMs(24_000)
                    factory.setDataSourceFactory(DefaultDataSource.Factory(ctx, http))
                    factory.setLoadErrorHandlingPolicy(PictureSubtitleLoadPolicy())
                }
                player.setMediaSource(factory.createMediaSource(mediaItem))
            } else {
                player.setMediaItem(mediaItem)
            }
            pb = p
            player.prepare()
            if (p.mode == "direct" && pos > 1) player.seekTo((pos * 1000).toLong()) // an HLS session already starts at `pos`
            player.setPlaybackSpeed(speed)
            player.playWhenReady = true
            if (live && !radio) LiveHistory.push(ctx, owner, -item.id)
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) { error = friendlyError(e.message) }
    }
    fun absolutePos() = cast?.position() ?: tvConnect?.position() ?: (base + player.currentPosition / 1000.0)

    fun connectAudio(playback: Playback): List<Track> =
        if (live) playback.audioTracks.mapIndexed { index, track -> track.asTrack(index, "Audio") }
        else playback.audio
    fun connectSubtitles(playback: Playback): List<Track> =
        if (live) playback.subTracks.mapIndexed { index, track -> track.asTrack(index, "Subtitle") }
        else playback.subtitles + playback.bitmapSubtitles

    val receiverState = rememberUpdatedState<() -> ConnectState> {
        val current = pb
        if (cast != null || tvConnect != null || current == null) ConnectState()
        else {
            val position = absolutePos().coerceAtLeast(0.0)
            val duration = item.duration ?: (player.duration / 1000.0).takeIf { it > 0.0 }?.plus(base)
            ConnectState(
                title = item.title.take(256),
                position = position.takeUnless { live },
                duration = duration.takeUnless { live },
                paused = !player.playWhenReady,
                volume = player.volume,
                media = ConnectMedia(
                    if (live) "live" else if (webVideo) "web" else "media",
                    if (live) -item.id else item.id,
                    if (live) 0.0 else position,
                ).takeIf { it.id > 0 },
                audio = connectAudio(current).take(32).map { ConnectTrack(it.index, tname(it).take(96)) },
                subtitles = connectSubtitles(current).take(32).map { ConnectTrack(it.index, tname(it).take(96)) },
            )
        }
    }
    val receiverCommand = rememberUpdatedState<suspend (ConnectCommand) -> Boolean> { command ->
        val current = pb
        val value = command.value?.takeIf { it.isFinite() }
        val index = value?.toInt()?.takeIf { it.toDouble() == value }
        if (cast != null || tvConnect != null) false
        else when {
            command.action == "stop" -> { onExit(); true }
            current == null -> false
            command.action == "pause" -> { player.pause(); true }
            command.action == "resume" -> { player.play(); true }
            command.action == "seek" && !live && value != null && value >= 0.0 -> {
                val duration = item.duration ?: (player.duration / 1000.0).takeIf { it > 0.0 }?.plus(base)
                val target = duration?.let { value.coerceAtMost(it) } ?: value
                if (current.mode == "direct") player.seekTo((target * 1000).toLong())
                else scope.launch {
                    val resume = player.playWhenReady
                    load(target)
                    player.playWhenReady = resume
                }
                true
            }
            command.action == "volume" && value != null && value in 0.0..1.0 -> {
                player.volume = value.toFloat()
                true
            }
            command.action == "channel" && live && index == -1 && navigation.previous != null -> { onZap(-1); true }
            command.action == "channel" && live && index == 1 && navigation.next != null -> { onZap(1); true }
            command.action == "audio" && index != null && connectAudio(current).any { it.index == index } -> {
                audioIdx = index
                scope.launch { load(if (live) 0.0 else absolutePos()) }
                true
            }
            command.action == "subtitle" && index != null &&
                (index == -1 || connectSubtitles(current).any { it.index == index }) -> {
                if (live) liveSub = index.takeIf { it >= 0 }
                else {
                    chose = true
                    subIdx = index.takeIf { choice -> current.subtitles.any { it.index == choice } } ?: -1
                    bitmapSub = index.takeIf { choice -> current.bitmapSubtitles.any { it.index == choice } }
                }
                scope.launch { load(if (live) 0.0 else absolutePos()) }
                true
            }
            else -> false
        }
    }
    DisposableEffect(receiver) {
        receiver?.playerState = { receiverState.value() }
        receiver?.playerCommand = { receiverCommand.value(it) }
        onDispose {
            receiver?.playerState = null
            receiver?.playerCommand = null
        }
    }

    fun resumeLocal(remote: ReceiverPlayback) {
        if (cast !== remote) return
        val at = remote.position()
        cast = null
        menu = false
        Cast.stop(ctx, remote.session)
        scope.launch {
            withContext(NonCancellable) {
                remote.sid?.let { runCatching { Api.stopSession(owner, it) } }
            }
            load(at)
        }
    }

    fun scanTvs() {
        val connection = owner.connection
        val selectedOrigin = connection?.origin ?: owner.origins.firstOrNull()
        val discoveryOwner = Api.PlaybackOwner(owner.credential, listOfNotNull(selectedOrigin), connection)
        connectOwner = discoveryOwner
        connectBusy = true
        connectDevices = emptyList()
        connectMessage = "Scanning for TVs…"
        scope.launch {
            suspend fun scan(companion: Boolean): List<TvConnectDevice>? = try {
                Api.discoverConnect(discoveryOwner, companion)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            try {
                val (lan, roku) = coroutineScope {
                    val lan = async { scan(false) }
                    val roku = async { scan(true) }
                    lan.await() to roku.await()
                }
                connectDevices = lan.orEmpty() + roku.orEmpty()
                connectMessage = when {
                    lan == null && roku == null -> "TV discovery is unavailable on this server."
                    lan == null -> "AirPlay and DLNA discovery is unavailable on this server."
                    roku == null -> "Roku app discovery is unavailable on this server."
                    connectDevices.isEmpty() -> "No TVs found. For Roku app playback, open and pair the Nerdflix Roku app."
                    else -> ""
                }
            } finally {
                connectBusy = false
            }
        }
    }

    fun sendToTv(device: TvConnectDevice, action: String, seekBy: Double = 0.0) {
        connectBusy = true
        connectMessage = ""
        val at = absolutePos().coerceAtLeast(0.0)
        val target = if (action == "seek") (at + seekBy).coerceIn(0.0, item.duration?.takeIf { it > 0 } ?: Double.MAX_VALUE) else null
        scope.launch {
            try {
                val media = if (action == "play") ConnectMedia("media", item.id, at) else null
                Api.sendConnect(connectOwner, device, action, media, target)
                when (action) {
                    "play" -> {
                        tvConnect = TvConnectPlayback(device, at)
                        player.pause()
                    }
                    "stop" -> {
                        tvConnect = null
                        menu = false
                        load(at)
                    }
                    else -> tvConnect = TvConnectPlayback(device, target ?: at,
                        paused = action == "pause" || (action == "seek" && tvConnect?.paused == true))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                connectMessage = "Couldn't $action on ${device.name}. ${e.message.orEmpty()} If the TV requires pairing, complete it on the TV."
            } finally {
                connectBusy = false
            }
        }
    }

    DisposableEffect(player, tvConnect != null) {
        if (tvConnect == null) onDispose {}
        else {
            val listener = object : Player.Listener {
                override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                    if (playWhenReady && tvConnect != null) player.pause()
                }
            }
            player.addListener(listener)
            onDispose { player.removeListener(listener) }
        }
    }

    DisposableEffect(cast) {
        val remote = cast
        val stopWatching = remote?.let { Cast.watchEnd(ctx, it.session) { resumeLocal(it) } }
        onDispose { stopWatching?.invoke() }
    }
    var markers by remember { mutableStateOf<List<Marker>>(emptyList()) }
    var localAuto by remember { mutableStateOf(ctx.getSharedPreferences("hmp", 0).getBoolean("autoskip", false)) }
    val auto = profileAutoSkip ?: localAuto
    var now by remember { mutableDoubleStateOf(0.0) }
    LaunchedEffect(item.id) { chapters = if (live || webVideo) emptyList() else runCatching { Api.chapters(item.id, owner) }.getOrDefault(emptyList()) }
    LaunchedEffect(item.id) { // seek previews: the server builds the sprite sheet on first request, so poll until ready
        if (live || webVideo || item.type == "audio" || item.type == "track") return@LaunchedEffect
        repeat(20) {
            val t = runCatching { Api.trickplay(item.id, owner) }.getOrNull()
            if (t?.status == "ready" && t.url != null) {
                tp = t
                sheet = withContext(kotlinx.coroutines.Dispatchers.IO) { runCatching { java.net.URL(owner.absolute(t.url)).openStream().use { android.graphics.BitmapFactory.decodeStream(it) } }.getOrNull() }
                return@LaunchedEffect
            }
            if (t == null || t.status == "none") return@LaunchedEffect
            delay(5000)
        }
    }
    LaunchedEffect(item.id) { markers = if (live || webVideo) emptyList() else runCatching { Api.markers(item.id, owner) }.getOrDefault(emptyList()) }
    LaunchedEffect(item.id) { while (!live) { now = absolutePos(); delay(500) } }
    var nextCanceled by remember(item.id) { mutableStateOf(false) }
    var upNext by remember(item.id) { mutableStateOf<Item?>(null) }
    LaunchedEffect(item.id) { if (!live && !webVideo && item.type != "audio" && item.type != "track") upNext = queueNext(item) ?: runCatching { Api.next(item.id, owner) }.getOrNull() }
    // Up next: when an episode (or track) ends, start the one the server says follows it.
    DisposableEffect(item.id) {
        val l = object : Player.Listener { override fun onPlaybackStateChanged(st: Int) {
            if (st == Player.STATE_ENDED && SleepTimer.minutes == SleepTimer.THIS_TITLE) SleepTimer.clear()
            else if (st == Player.STATE_ENDED && !live && !webVideo && !nextCanceled) scope.launch { val n = queueNext(item) ?: runCatching { Api.next(item.id, owner) }.getOrNull(); if (n != null) onNext(n) else if (item.isAudioTrack) onExit() } // last track: the mini player goes away
        } }
        player.addListener(l); onDispose { player.removeListener(l) }
    }

    DisposableEffect(item.id) { // a file the TV cannot decode: retry once through the server's transcoder, else say what failed
        val l = object : Player.Listener { override fun onPlayerError(e: androidx.media3.common.PlaybackException) {
            if ((!live || radio) && !force) { force = true; scope.launch { load(absolutePos()) } } else error = friendlyError(null, e.errorCodeName) // a station the TV cannot open itself was retried through the server first
        } }
        player.addListener(l); onDispose { player.removeListener(l) }
    }
    fun stopPlaying() {
        player.pause()
        cast?.session?.remoteMediaClient?.pause()
        tvConnect?.let { if (!it.paused && it.device.supports("pause")) sendToTv(it.device, "pause") }
    }
    LaunchedEffect(SleepTimer.minutes, SleepTimer.until) {
        SleepTimer.left(android.os.SystemClock.elapsedRealtime())?.let { left ->
            delay(left)
            stopPlaying()
            SleepTimer.clear()
            flash = "Sleep timer: paused"
        }
    }
    LaunchedEffect(item.id) { load(item.progress?.takeIf { it.resumable }?.pos ?: 0.0) }
    LaunchedEffect(item.id) {
        while (!live && !webVideo) {
            delay(10_000)
            val total = item.duration ?: (player.duration / 1000.0)
            if (tvConnect == null && total > 0 && (cast != null || player.playbackState == Player.STATE_READY)) {
                runCatching { Api.saveProgress(owner, item.id, absolutePos(), total) }.getOrNull()?.let { reason ->
                    stopPlaying()
                    error = reason.replaceFirstChar { it.uppercase() } + "."
                }
            }
        }
    }
    DisposableEffect(Unit) {
        onDispose {
            val remote = cast
            val total = item.duration ?: (player.duration / 1000.0)
            val at = if (tvConnect == null && !live && !webVideo && total > 0 && (remote != null || player.playbackState != Player.STATE_IDLE)) absolutePos() else 0.0
            val sessions = listOfNotNull(sid, remote?.sid).distinct()
            cast = null
            remote?.let { Cast.stop(ctx, it.session) }
            player.release()
            if (at > 1 || sessions.isNotEmpty()) Thread {
                kotlinx.coroutines.runBlocking {
                    if (at > 1) runCatching { Api.saveProgress(owner, item.id, at, total) }
                    onProgressSettled()
                    for (session in sessions) runCatching { Api.stopSession(owner, session) }
                }
            }.start() else onProgressSettled()
        }
    }
    DisposableEffect(menu) { // discover Cast devices only while the menu is open
        val stop = if (menu && !live) Cast.watchRoutes(ctx) { routes = it } else ({})
        onDispose { stop() }
    }
    var guideOn by remember { mutableStateOf(false) } // channel list over the video (Guide key, or Left while the controls are hidden)
    if (menu) BackHandler { menu = false }
    if (guideOn) BackHandler { guideOn = false }

    // Number keys tune a channel by number after a short pause (2 4 1 -> 241, or 2.1 -> 21); the digits show top-right while typing.
    // Info banner on a channel change (and the remote's Info key): logo, number, now with progress, next, clock; gone after 4 s.
    var infoTick by remember { mutableIntStateOf(0) }
    var infoOn by remember { mutableStateOf(false) }
    LaunchedEffect(item.id, infoTick, chans.isNotEmpty()) { if (live && chans.isNotEmpty()) { infoOn = true; delay(4000); infoOn = false } }
    // Colour keys: Green favourite, Yellow zap filter (All / Favourites / group), Blue audio and subtitles (the Menu panel); Red stays "record" in the guide.
    LaunchedEffect(flash) { if (flash.isNotEmpty()) { delay(2000); flash = "" } }
    var zapSeen by remember { mutableStateOf(zapMode) }
    LaunchedEffect(zapMode) { if (zapMode != zapSeen) { zapSeen = zapMode; flash = "CH+/CH-: $zapMode" } }
    var noChan by remember { mutableStateOf("") }
    var typed by remember { mutableStateOf("") }
    LaunchedEffect(typed) {
        val number = typed
        if (number.isNotEmpty()) {
            delay(1500)
            val tuned = onNumber(number)
            typed = ""
            if (!tuned) noChan = number
        }
    }
    LaunchedEffect(noChan) { if (noChan.isNotEmpty()) { delay(1200); noChan = "" } } // its own effect: clearing `typed` above cancels the one that set it
    val upDur = item.duration ?: if (player.duration > 0) player.duration / 1000.0 else 0.0
    val upLeft = (upDur - now).toInt() + 1
    val upShown = cast == null && tvConnect == null && !live && !nextCanceled && SleepTimer.minutes != SleepTimer.THIS_TITLE && upNext != null && upDur > 60 && upLeft in 1..15 // the "Up next" card is on screen
    val pillFocus = remember { androidx.compose.ui.focus.FocusRequester() }
    var showPlaybackShortcuts by remember { mutableStateOf(false) }
    LaunchedEffect(showPlaybackShortcuts) {
        if (showPlaybackShortcuts) runCatching { pillFocus.requestFocus() }
    }
    LaunchedEffect(menu, hidden) {
        if (menu || hidden) showPlaybackShortcuts = false
    }
    var pillsHasFocus by remember { mutableStateOf(false) } // the bottom pill row has focus (the controller may time out meanwhile; the row stays)
    PlayerCanvas((if (hidden) Modifier.size(1.dp).clipToBounds() else Modifier.fillMaxSize()).onPreviewKeyEvent { e ->
        val digit = if (live && !menu && e.type == KeyEventType.KeyUp) (e.key.nativeKeyCode - android.view.KeyEvent.KEYCODE_0).takeIf { it in 0..9 } else null
        if (error.isNotEmpty()) false // the error card's buttons take the keys
        else if (live && !menu && !guideOn && e.type == KeyEventType.KeyUp && (e.key == Key.ProgramRed || e.key.nativeKeyCode == android.view.KeyEvent.KEYCODE_LAST_CHANNEL)) {
            scope.launch { onNumber("0") }
            true
        }
        else if (pillsHasFocus && !menu) { if (e.type == KeyEventType.KeyDown && e.key == Key.DirectionDown) { showPlaybackShortcuts = false; view?.requestFocus(); true } else false } // Left/Right/OK move within the pills
        else if (!live && !hidden && !menu && ctrl && e.type == KeyEventType.KeyDown && e.key == Key.DirectionUp &&
            view?.isControllerFullyVisible == true && !recs &&
            (!seekable || view?.findFocus()?.id == androidx.media3.ui.R.id.exo_progress)) {
            showPlaybackShortcuts = true
            true
        } // Up from the controls enters the pill row
        else if (guideOn) false
        else if (live && !menu && e.key == Key.DirectionLeft) { if (e.type == KeyEventType.KeyUp) { view?.hideController(); guideOn = true }; true } // live has nothing to seek: Left is the channel list, controls showing or not
        else if (live && !menu && e.type == KeyEventType.KeyUp && e.key == Key.Guide) { guideOn = true; true }
        else if (digit != null) { typed = (typed + digit).takeLast(4); true }
        else if (live && !menu && e.type == KeyEventType.KeyUp && e.key == Key.ProgramGreen) { flash = if ("l${-item.id}" in favs) "Removed from favourites" else "★ Added to favourites"; onFav(); true }
        else if (live && !menu && e.type == KeyEventType.KeyUp && e.key == Key.ProgramYellow) { onZapMode(); true }
        else if (live && e.type == KeyEventType.KeyUp && e.key == Key.ProgramBlue) { menu = true; true }
        else if (live && e.type == KeyEventType.KeyUp && e.key == Key.Info) { infoTick++; true }
        else if (live && e.type == KeyEventType.KeyUp && (e.key == Key.ChannelUp || e.key == Key.PageUp)) { onZap(1); true } // CH+/CH-: next or previous live channel
        else if (live && e.type == KeyEventType.KeyUp && (e.key == Key.ChannelDown || e.key == Key.PageDown)) { onZap(-1); true }
        else if (live && !menu && e.type == KeyEventType.KeyUp && e.key == Key.DirectionUp) { onZap(1); true } // live: remote Up/Down change channel too
        else if (live && !menu && e.type == KeyEventType.KeyUp && e.key == Key.DirectionDown) { onZap(-1); true }
        else if (live && !menu && e.key in listOf(Key.DirectionUp, Key.DirectionDown)) true // swallow the key-down halves
        else if (!menu && e.type == KeyEventType.KeyDown && e.key in listOf(Key.DirectionCenter, Key.Enter, Key.DirectionUp, Key.DirectionDown, Key.DirectionLeft, Key.DirectionRight) && view?.isControllerFullyVisible == false) { view?.showController(); true }
        else if (upShown && !menu && (e.key == Key.DirectionCenter || e.key == Key.Enter) && view?.isControllerFullyVisible == false) { if (e.type == KeyEventType.KeyUp) upNext?.let(onNext); true } // OK on the card plays it; with the controls showing OK stays pause/play
        else if (cast == null && tvConnect == null && !live && !menu && upNext != null && e.type == KeyEventType.KeyUp && e.key == Key.MediaNext) { upNext?.let(onNext); true } // Next key on the remote skips to the queued/next episode
        else if (e.type == KeyEventType.KeyUp && e.key == Key.Menu) { menu = !menu; true } else false
    }) {
        AndroidView(factory = { c ->
            val surface = if (live) PlayerView(c) else
                android.view.LayoutInflater.from(c).inflate(R.layout.nerdflix_player_view, null) as PlayerView
            surface.apply {
            this.player = player; useController = true; controllerShowTimeoutMs = if (isAudio && !live) 0 else 5000
            if (isAudio && !live) {
                val controls = findViewById<android.view.View>(androidx.media3.ui.R.id.exo_bottom_bar)
                val bottom = (165 * resources.displayMetrics.density).toInt()
                addOnLayoutChangeListener { _, left, _, right, _, oldLeft, _, oldRight, _ ->
                    val width = right - left
                    if (width != oldRight - oldLeft) {
                        val params = controls.layoutParams as android.widget.FrameLayout.LayoutParams
                        params.marginStart = (width * 0.48f).toInt()
                        params.bottomMargin = bottom
                        controls.layoutParams = params
                    }
                }
                findViewById<android.widget.TextView>(R.id.player_back)?.setText(R.string.player_music)
            }
            setShowBuffering(PlayerView.SHOW_BUFFERING_ALWAYS)
            setShowRewindButton(true); setShowFastForwardButton(true); setShowPreviousButton(false); setShowNextButton(false); setShowShuffleButton(false); setShowSubtitleButton(false)
            findViewById<android.view.View>(R.id.player_back)?.setOnClickListener { if (isAudio && !live) minimizePlayer() else exitPlayer() }
            findViewById<android.view.View>(R.id.player_audio)?.setOnClickListener { trackPanel = "audio"; menu = true }
            findViewById<android.view.View>(R.id.player_captions)?.setOnClickListener { trackPanel = "captions"; menu = true }
            // Name the focused icon (audio, subtitles, settings): the icons alone are not self-explanatory on a TV.
            findViewById<android.widget.TextView>(R.id.player_hint)?.let { hint ->
                for (id in intArrayOf(R.id.player_audio, R.id.player_captions, androidx.media3.ui.R.id.exo_settings)) findViewById<android.view.View>(id)?.setOnFocusChangeListener { v, focused ->
                    hint.text = if (v.id == androidx.media3.ui.R.id.exo_settings) "Audio & subtitles" else v.contentDescription
                    hint.visibility = if (focused) android.view.View.VISIBLE else android.view.View.GONE
                }
            }
            setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { v -> ctrl = v == android.view.View.VISIBLE })
            findViewById<android.view.View>(androidx.media3.ui.R.id.exo_settings)?.setOnClickListener { menu = true } // the gear opens our panel (server-side audio/subtitles), not Media3's
            subtitleView?.setFractionalTextSize(0.055f); subtitleView?.setBottomPaddingFraction(0.12f); isFocusable = true; isFocusableInTouchMode = true; view = this
            (findViewById<android.view.View>(androidx.media3.ui.R.id.exo_progress) as? androidx.media3.ui.TimeBar)?.addListener(object : androidx.media3.ui.TimeBar.OnScrubListener {
                override fun onScrubStart(t: androidx.media3.ui.TimeBar, position: Long) { scrub = position / 1000 }
                override fun onScrubMove(t: androidx.media3.ui.TimeBar, position: Long) { scrub = position / 1000 }
                override fun onScrubStop(t: androidx.media3.ui.TimeBar, position: Long, canceled: Boolean) { scrub = null }
            })
        } }, modifier = Modifier.fillMaxSize(), update = {
            (it.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_progress) as? androidx.media3.ui.DefaultTimeBar)?.apply {
                setPlayedColor(accent.toArgb())
                setScrubberColor(Color.White.toArgb())
                setBufferedColor(0x66FFFFFF)
                setAdMarkerColor(0xFFFFC107.toInt())
                if (!live) visibility = if (seekable) android.view.View.VISIBLE else android.view.View.INVISIBLE
            }
            if (!live) {
                it.findViewById<android.view.View>(androidx.media3.ui.R.id.exo_time)?.visibility = android.view.View.INVISIBLE
                it.findViewById<android.view.View>(R.id.player_audio)?.apply {
                    visibility = if (isAudio) android.view.View.GONE else android.view.View.VISIBLE
                    val selected = pb?.audio?.firstOrNull { track -> track.index == (audioIdx ?: pb?.audioIndex) }
                    contentDescription = selected?.let { track -> "Audio: " + tname(track) } ?: context.getString(R.string.player_audio)
                    isEnabled = pb?.audio?.size?.let { it > 1 } == true
                }
                it.findViewById<android.view.View>(R.id.player_captions)?.apply {
                    visibility = if (isAudio) android.view.View.GONE else android.view.View.VISIBLE
                    val selected = pb?.subtitles?.firstOrNull { track -> track.index == subIdx }
                        ?: pb?.bitmapSubtitles?.firstOrNull { track -> track.index == bitmapSub }
                    contentDescription = selected?.let { track -> "Subtitles: " + tname(track) } ?: context.getString(R.string.player_captions)
                    isEnabled = pb != null
                }
            }
            it.useController = cast == null && tvConnect == null && !menu && !guideOn && !hidden; it.isFocusable = !hidden; it.isFocusableInTouchMode = !hidden; it.resizeMode = fit
            // Audio: the visualiser lives in the player's overlay layer, between the picture and the controls, so the controls stay visible on top of it.
            it.overlayFrameLayout?.let { ov -> if (isAudio && ov.childCount == 0) ov.addView(androidx.compose.ui.platform.ComposeView(ov.context).apply { setContent { Spectrum(player, vizStyle, Modifier.fillMaxSize()) } }) else if (!isAudio && ov.childCount > 0) ov.removeAllViews() }
             it.videoSurfaceView?.let { sv -> sv.scaleX = zoom; sv.scaleY = zoom } }) // controller off while the panel is open so it cannot steal D-pad focus
        // Without this Google TV's screensaver starts a few minutes into a video; hold the screen on only while actually playing.
        DisposableEffect(view, player) {
            val v = view
            val l = object : Player.Listener {
                override fun onIsPlayingChanged(p: Boolean) { v?.keepScreenOn = p }
                override fun onEvents(player: Player, events: Player.Events) {
                    seekable = player.isCurrentMediaItemSeekable
                }
            }
            v?.keepScreenOn = player.isPlaying; player.addListener(l)
            onDispose { player.removeListener(l); v?.keepScreenOn = false }
        }
        LaunchedEffect(view, menu, guideOn, hidden) { if (!menu && !guideOn && !hidden) view?.let { v -> delay(150); v.requestFocus(); v.showController() } } // key events go to the controller only while the view has focus
        if (ctrl && !menu && !radio && live) {
            Row(Modifier.align(Alignment.TopStart).fillMaxWidth().background(androidx.compose.ui.graphics.Brush.verticalGradient(listOf(Color(0xCC000000), Color.Transparent))).padding(start = 48.dp, end = 48.dp, top = 24.dp, bottom = 40.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(item.title, fontSize = 24.sp, maxLines = 1, modifier = Modifier.weight(1f))
                val dur = item.duration ?: (player.duration / 1000.0)
                if (!live && dur > 0) Text("Ends " + java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(System.currentTimeMillis() + ((dur - now) / speed * 1000).toLong())), fontSize = 16.sp, color = Color(0xFFCCCCCC))
                Text("   Menu: audio · subtitles · speed", fontSize = 14.sp, color = Color(0xFF999999))
            }
        }
        if (!live && ctrl && !menu && !hidden && error.isEmpty()) {
            Text(detailClock(), Modifier.align(Alignment.TopEnd).padding(end = TvDesign.gutter, top = 27.dp),
                color = Color.White, fontSize = 13.sp)
            if (!isAudio && !showPlaybackShortcuts && !pillsHasFocus && scrub == null) Column(Modifier.align(Alignment.BottomStart).fillMaxWidth()
                .padding(start = TvDesign.gutter, end = TvDesign.gutter, bottom = 111.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(item.title, fontSize = 28.sp, fontWeight = FontWeight.Bold, maxLines = 1, color = Color.White)
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    val facts = listOfNotNull(item.year?.toString(), item.genres.take(2).joinToString(" · ").ifBlank { null }, item.resolution, item.certification,
                        item.season?.let { "S$it E${item.episode ?: 0}" })
                    Text(facts.joinToString("  ·  "), fontSize = 13.sp, color = Color.White,
                        maxLines = 1, modifier = Modifier.weight(1f))
                    val duration = item.duration?.takeIf { it > 0 }
                        ?: (player.duration / 1000.0 + base).takeIf { player.duration != C.TIME_UNSET && it > 0 }
                    if (seekable && duration != null) {
                        Text("${transportTime(now)}    /    ${transportTime(duration)}", fontSize = 13.sp, color = Color.White)
                    }
                }
            }
        }
        // Bottom pill row: time left, then Up next / Audio & subtitles / Mini player. Up from the controls enters it, Down leaves.
        if (!live && !hidden && !menu && (showPlaybackShortcuts || pillsHasFocus)) Row(
            Modifier.align(if (isAudio) Alignment.TopCenter else Alignment.BottomCenter)
                .padding(top = if (isAudio) 54.dp else 0.dp, bottom = if (isAudio) 0.dp else 154.dp)
                .focusRequester(pillFocus).onFocusChanged { pillsHasFocus = it.hasFocus }.focusGroup(),
            horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            if (upDur > 0) Text(remainingLabel((upDur - now) / speed), fontSize = 14.sp, color = Color(0xFFDDDDDD), modifier = Modifier.padding(end = 6.dp))
            if (upShown) Pill("Cancel auto-play") { nextCanceled = true }
            upNext?.let { n -> Pill("Up next · " + n.label.take(26)) { onNext(n) } }
            Pill(if (isAudio) "Visualiser" else "Audio & subtitles") { menu = true }
            if (isAudio) { Pill("Mini player") { onMini() }; Pill("Stop") { onExit() } }
        }
        if (isAudio && !radio && !hidden && !menu && error.isEmpty()) {
            val metadata = player.mediaMetadata
            val duration = item.duration?.takeIf { it > 0 }
                ?: (player.duration / 1000.0 + base).takeIf { player.duration != C.TIME_UNSET && it > 0 }
            val artwork = remember(item.art, item.poster) {
                item.art?.let { runCatching { owner.absolute(it) }.getOrNull() } ?: owner.image(item.poster, "w500")
            }
            AudioNowPlaying(item, artwork,
                listOfNotNull(item.artist ?: metadata.artist?.toString(), item.album ?: metadata.albumTitle?.toString()).joinToString("  ·  "),
                now, duration?.takeIf { seekable }, queueNext(item), onNext, queue, owner)
        }
        if (radio) Column(Modifier.align(Alignment.Center), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(item.title, fontSize = 28.sp)
            Text(heard ?: "Live radio", fontSize = 18.sp, color = Color(0xFFAAAAAA), maxLines = 2)
        }
        if (radio && !item.art.isNullOrBlank()) AsyncImage(item.art, item.title, Modifier.align(Alignment.BottomEnd).padding(48.dp).size(120.dp), contentScale = ContentScale.Fit) // station logo in the corner, out of the visualiser's way
        if (typed.isNotEmpty() || noChan.isNotEmpty()) Text(if (typed.isNotEmpty()) typed else "No channel $noChan", fontSize = 44.sp, modifier = Modifier.align(Alignment.TopEnd).padding(48.dp).background(Color(0xAA000000), androidx.compose.foundation.shape.RoundedCornerShape(8.dp)).padding(horizontal = 18.dp, vertical = 8.dp))
        if (flash.isNotEmpty()) Text(flash, fontSize = 22.sp, modifier = Modifier.align(Alignment.TopCenter).padding(top = 40.dp).background(Color(0xCC000000), androidx.compose.foundation.shape.RoundedCornerShape(8.dp)).padding(horizontal = 18.dp, vertical = 8.dp))
        if (live && infoOn && !menu) channelsById[-item.id]?.let { InfoBanner(it, Modifier.align(Alignment.BottomStart).padding(start = 48.dp, bottom = 215.dp)) }
        if (live && guideOn && chans.isNotEmpty()) {
            val history = remember(recent, localRecent) { LiveHistory.candidates(localRecent, recent) }
            ChannelList(chans, -item.id, favs, history, Modifier.align(Alignment.CenterStart)) {
                guideOn = false
                if (it.id != -item.id) onPick(it)
            }
        }
        // Previous / next channel (Down / Up on the remote) with logo, number and what is on, above the controls; same strip as the web player.
        val previousChannel = navigation.previous?.let(channelsById::get)
        val nextChannel = navigation.next?.let(channelsById::get)
        if (live && ctrl && !menu && previousChannel != null && nextChannel != null) Row(Modifier.align(Alignment.BottomStart).fillMaxWidth().padding(start = 48.dp, end = 48.dp, bottom = 130.dp), horizontalArrangement = Arrangement.SpaceBetween) {
            ChannelChip(previousChannel, "▼")
            ChannelChip(nextChannel, "▲")
        }
        if (recs && !menu) Column(Modifier.align(Alignment.TopStart).fillMaxWidth().background(androidx.compose.ui.graphics.Brush.verticalGradient(listOf(Color(0xE6000000), Color.Transparent))).padding(start = 48.dp, top = 24.dp, bottom = 32.dp)) {
            Text("More like this", fontSize = 20.sp)
            androidx.compose.foundation.lazy.LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.padding(top = 8.dp)) {
                items(similar.take(12)) { s -> Button(onClick = { onNext(s) }, modifier = Modifier.width(110.dp).height(165.dp), contentPadding = PaddingValues(0.dp)) {
                    AsyncImage(owner.image(s.poster), s.title, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                } }
            }
        }
        // Nothing to draw until the server answers; a web title can take most of a minute to resolve.
        if (pb == null && cast == null && error.isEmpty() && !radio) Text(if (webVideo) "Finding the stream. This can take a minute…" else "Loading…", fontSize = 20.sp, color = Color.White, modifier = Modifier.align(Alignment.Center).background(Color(0xCC000000), androidx.compose.foundation.shape.RoundedCornerShape(8.dp)).padding(horizontal = 18.dp, vertical = 10.dp))
        if (!menu) tvConnect?.let {
            Text("Playing on ${it.device.name} (Menu for controls)", Modifier.align(Alignment.TopCenter).padding(24.dp).background(Color(0xCC000000)).padding(8.dp))
        }
        cast?.let { Text("Casting to ${it.name}  (Menu: stop)", Modifier.align(Alignment.TopCenter).padding(24.dp).background(Color(0xCC000000)).padding(8.dp)) }
        if (error.isNotEmpty()) Column(Modifier.align(Alignment.Center).background(Color(0xE6101010), androidx.compose.foundation.shape.RoundedCornerShape(12.dp)).padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(16.dp)) {
            val retryFocus = remember { androidx.compose.ui.focus.FocusRequester() }
            LaunchedEffect(error) { delay(150); runCatching { retryFocus.requestFocus() } }
            Text(error, color = Color.White, fontSize = 20.sp)
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Button(onClick = { error = ""; force = false; scope.launch { load(absolutePos()) } }, modifier = Modifier.focusRequester(retryFocus)) { Text("Retry") }
                if (live && nextChannel != null) Button(onClick = { error = ""; onZap(1) }) { Text("Next channel") }
            }
        }
        val cur = if (cast != null || tvConnect != null) null else markers.firstOrNull { now >= it.start && now < it.end - 1 }
        LaunchedEffect(cur) { if (auto && cur != null) { if (pb?.mode == "direct") player.seekTo((cur.end * 1000).toLong()) else load(cur.end) } }
        cur?.let { m ->
            Button(onClick = { if (pb?.mode == "direct") player.seekTo((m.end * 1000).toLong()) else scope.launch { load(m.end) } }, modifier = Modifier.align(Alignment.BottomEnd).padding(48.dp)) {
                Text(if (m.kind == "intro") "Skip intro" else "Skip credits", fontSize = 16.sp)
            }
        }
        val nx = upNext
        if (nx != null && upShown && !menu) Column(
            Modifier.align(Alignment.BottomEnd).padding(end = TvDesign.gutter, bottom = 186.dp)
                .width(300.dp).clip(RoundedCornerShape(TvDesign.radius)).background(Color(0xE6101010)).padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text("Up next in $upLeft s", fontSize = 13.sp, color = Color(0xFFAAAAAA))
            Text(nx.label, fontSize = 18.sp, maxLines = 2)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                DetailButton("Play now", { onNext(nx) }, primary = true)
                DetailButton("Cancel", { nextCanceled = true })
            }
        }
        val sc = scrub
        if (!live && ctrl && sc != null && seekable && !menu) {
            val abs = if (pb?.mode == "direct") sc.toDouble() else base + sc
            val sh = sheet
            val t = tp
            val index = t?.takeIf { it.interval > 0 && it.count > 0 }?.let { (abs / it.interval).toInt().coerceIn(0, it.count - 1) }
            val frame = remember(sh, t, index) {
                if (sh == null || t == null || index == null || t.cols <= 0 || t.w <= 0 || t.h <= 0) null
                else {
                    val x = (index % t.cols) * t.w
                    val y = (index / t.cols) * t.h
                    if (x + t.w <= sh.width && y + t.h <= sh.height)
                        android.graphics.Bitmap.createBitmap(sh, x, y, t.w, t.h).asImageBitmap()
                    else null
                }
            }
            BoxWithConstraints(Modifier.align(Alignment.BottomCenter).fillMaxWidth()
                .padding(horizontal = TvDesign.gutter).padding(bottom = 120.dp)) {
                val previewWidth = if (frame == null) 76.dp else 152.dp
                val barDuration = player.duration.takeIf { it > 0 }?.div(1000.0)
                val fraction = barDuration?.let { (sc / it).coerceIn(0.0, 1.0).toFloat() } ?: 0f
                val offset = (maxWidth * fraction - previewWidth / 2).coerceIn(0.dp, (maxWidth - previewWidth).coerceAtLeast(0.dp))
                val shape = RoundedCornerShape(TvDesign.radius)
                Column(Modifier.offset(x = offset).width(previewWidth).clip(shape)
                    .background(Color(0xFF101218)).border(TvDesign.ringWidth, Color.White, shape),
                    horizontalAlignment = Alignment.CenterHorizontally) {
                    frame?.let { Image(it, null, Modifier.fillMaxWidth().aspectRatio(16f / 9f), contentScale = ContentScale.Crop) }
                    Text(transportTime(abs), Modifier.padding(vertical = 5.dp), fontSize = 12.sp, color = Color.White)
                }
            }
        }
        val p = pb
        if (menu && p != null) Column(Modifier.align(Alignment.CenterEnd).padding(32.dp).width(432.dp).heightIn(max = 600.dp).verticalScroll(rememberScrollState()).background(Color(0xE6101010)).padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (cast == null && tvConnect == null && isAudio) Button(onClick = { vizStyle = nextVizStyle(vizStyle); vizPrefs.edit().putString("viz_style", vizStyle).apply() }, modifier = Modifier.fillMaxWidth()) { Text("Visualiser: ${vizStyle.replaceFirstChar { it.uppercase() }}") }
            if (!live && !webVideo && tvConnect == null && (routes.isNotEmpty() || cast != null)) {
                Text("Cast", fontSize = 16.sp, color = Color(0xFFAAAAAA))
                val remote = cast
                if (remote != null) Button(onClick = { resumeLocal(remote) }, modifier = Modifier.fillMaxWidth().focusRequester(firstOption)) {
                    Text("Stop casting to ${remote.name}", maxLines = 1)
                } else routes.forEach { route -> Button(onClick = {
                    connectingCast = true
                    menu = false
                    scope.launch {
                        var receiver: CastSession? = null
                        var pendingSid: String? = null
                        var handedOff = false
                        try {
                            val connected = Cast.connect(ctx, route)
                            receiver = connected
                            val at = absolutePos()
                            val offer = withContext(NonCancellable) {
                                Api.castPlayback(owner, item.id, at).also { pendingSid = it.sid }
                            }
                            ensureActive()
                            val timeline = CastTimeline(offer, at)
                            Cast.load(connected, owner.absolute(offer.url), offer.mode == "hls", item.title, timeline.receiverStartMs)
                            cast = ReceiverPlayback(route.name, connected, pendingSid, timeline)
                            handedOff = true
                            player.pause()
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            error = "Can't cast this (${e.message})."
                        } finally {
                            connectingCast = false
                            if (!handedOff) {
                                receiver?.let { Cast.stop(ctx, it) }
                                withContext(NonCancellable) {
                                    pendingSid?.let { runCatching { Api.stopSession(owner, it) } }
                                }
                            }
                        }
                    }
                }, enabled = !connectingCast && !connectBusy, modifier = Modifier.fillMaxWidth()) { Text(route.name, maxLines = 1) } }
            }
            if (cast != null) return@Column
            if (!live && !webVideo && item.id > 0) {
                val remote = tvConnect
                Text("Connect to TV", fontSize = 16.sp, color = Color(0xFFAAAAAA))
                if (remote == null) {
                    Button(onClick = { scanTvs() }, enabled = !connectBusy && !connectingCast, modifier = Modifier.fillMaxWidth()) {
                        Text("Scan for TVs")
                    }
                    connectDevices.forEach { device ->
                        Button(onClick = { sendToTv(device, "play") }, enabled = !connectBusy && !connectingCast, modifier = Modifier.fillMaxWidth()) {
                            Text(device.label, maxLines = 1)
                        }
                    }
                } else {
                    Text(remote.device.label)
                    val action = if (remote.paused) "resume" else "pause"
                    if (remote.device.supports(action)) Button(onClick = { sendToTv(remote.device, action) }, enabled = !connectBusy, modifier = Modifier.fillMaxWidth()) {
                        Text(if (remote.paused) "Resume" else "Pause")
                    }
                    if (remote.device.supports("seek")) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = { sendToTv(remote.device, "seek", -10.0) }, enabled = !connectBusy) { Text("Back 10 s") }
                        Button(onClick = { sendToTv(remote.device, "seek", 10.0) }, enabled = !connectBusy) { Text("Forward 10 s") }
                    }
                    if (remote.device.supports("stop")) Button(onClick = { sendToTv(remote.device, "stop") }, enabled = !connectBusy, modifier = Modifier.fillMaxWidth().focusRequester(firstOption)) {
                        Text("Stop and play here")
                    }
                }
                if (connectMessage.isNotEmpty()) Text(connectMessage)
                if (remote != null) return@Column
            }
            Text("Picture", fontSize = 16.sp, color = Color(0xFFAAAAAA))
            PlayerOptions(listOf(
                "Fit" to androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_FIT,
                "Crop" to androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_ZOOM,
                "Stretch" to androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_FILL,
                "Width" to androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_FIXED_WIDTH,
                "Height" to androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_FIXED_HEIGHT,
            ), fit) { fit = it }
            Text("Zoom", fontSize = 16.sp, color = Color(0xFFAAAAAA))
            PlayerOptions(listOf(1f, 1.15f, 1.3f, 1.5f, 2f).map { "${(it * 100).toInt()}%" to it }, zoom) { zoom = it }
            Text("Speed", fontSize = 16.sp, color = Color(0xFFAAAAAA))
            PlayerOptions(listOf(0.75f, 1f, 1.25f, 1.5f, 2f).map { "${it}x" to it }, speed) {
                speed = it
                player.setPlaybackSpeed(it)
            }
            Text("Sleep timer", fontSize = 16.sp, color = Color(0xFFAAAAAA))
            PlayerOptions(listOf(0, 15, 30, 45, 60, 90).map { (if (it == 0) "Off" else "$it min") to it } +
                if (live) emptyList() else listOf((if (item.season != null) "This episode" else "This title") to SleepTimer.THIS_TITLE),
                SleepTimer.minutes) { SleepTimer.set(it, android.os.SystemClock.elapsedRealtime()) }
            Button(onClick = {
                if (profileAutoSkip == null) {
                    localAuto = !auto
                    ctx.getSharedPreferences("hmp", 0).edit().putBoolean("autoskip", localAuto).apply()
                } else scope.launch {
                    try { onProfileLook(Api.saveLook(owner, "autoskip", kotlinx.serialization.json.JsonPrimitive(!auto))) }
                    catch (e: kotlinx.coroutines.CancellationException) { throw e }
                    catch (_: Exception) { flash = "Couldn't save playback preference" }
                }
            }, modifier = Modifier.fillMaxWidth()) { Text((if (auto) "✓ " else "") + "Auto-skip intros and credits", maxLines = 1) }
            Text("Subtitles", fontSize = 16.sp, color = Color(0xFFAAAAAA))
            Button(onClick = {
                subIdx = -1
                bitmapSub = null
                liveSub = null
                Picks.subOff = true
                chose = true
                menu = false
                scope.launch { load(absolutePos()) }
            }, modifier = Modifier.fillMaxWidth().focusRequester(firstOption)) {
                Text((if (subIdx < 0 && bitmapSub == null && liveSub == null) "✓ " else "") + "Off", maxLines = 1)
            }
            p.subTracks.forEachIndexed { n, lt -> val t = lt.asTrack(n, "Subtitle"); Button(onClick = { liveSub = t.index; menu = false; scope.launch { load(0.0) } }, modifier = Modifier.fillMaxWidth()) { Text((if (liveSub == t.index) "✓ " else "") + tname(t) + " (burned in)", maxLines = 1) } }
            p.subtitles.forEach { t -> Button(onClick = { subIdx = t.index; bitmapSub = null; Picks.subOff = false; Picks.subLang = t.lang; chose = true; menu = false; scope.launch { load(absolutePos()) } }, modifier = Modifier.fillMaxWidth()) { Text((if (subIdx == t.index) "✓ " else "") + tname(t), maxLines = 1) } }
            p.bitmapSubtitles.forEach { track ->
                Button(onClick = {
                    subIdx = -1
                    bitmapSub = track.index
                    chose = true
                    menu = false
                    scope.launch { load(absolutePos()) }
                }, modifier = Modifier.fillMaxWidth()) {
                    Text((if (bitmapSub == track.index) "✓ " else "") + tname(track) + " (burned in)", maxLines = 1)
                }
            }
            if (chapters.isNotEmpty()) {
                Text("Chapters", fontSize = 16.sp, color = Color(0xFFAAAAAA), modifier = Modifier.padding(top = 8.dp))
                chapters.forEach { c -> Button(onClick = { menu = false; if (p.mode == "direct") player.seekTo((c.start * 1000).toLong()) else scope.launch { load(c.start) } }, modifier = Modifier.fillMaxWidth()) { Text(c.title.ifEmpty { "Chapter" } + "  ·  " + "%d:%02d".format((c.start / 60).toInt(), (c.start % 60).toInt()), maxLines = 1) } }
            }
            if (p.audioTracks.size > 1) {
                Text("Audio", fontSize = 16.sp, color = Color(0xFFAAAAAA), modifier = Modifier.padding(top = 8.dp))
                p.audioTracks.forEachIndexed { n, lt -> val t = lt.asTrack(n, "Audio"); Button(onClick = { audioIdx = t.index; menu = false; scope.launch { load(0.0) } }, modifier = Modifier.fillMaxWidth().then(if (n == 0) Modifier.focusRequester(audioOption) else Modifier)) { Text((if (audioIdx == t.index || (audioIdx == null && n == 0)) "✓ " else "") + tname(t), maxLines = 1) } }
            }
            if (p.audio.size > 1) {
                Text("Audio", fontSize = 16.sp, color = Color(0xFFAAAAAA), modifier = Modifier.padding(top = 8.dp))
                p.audio.forEachIndexed { i, t -> Button(onClick = { audioIdx = t.index; Picks.audioLang = t.lang; menu = false; scope.launch { load(absolutePos()) } }, modifier = Modifier.fillMaxWidth().then(if (i == 0 && p.audioTracks.size <= 1) Modifier.focusRequester(audioOption) else Modifier)) { Text((if (audioIdx == t.index || (audioIdx == null && p.audioIndex == t.index)) "✓ " else "") + tname(t), maxLines = 1) } }
            }
        }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun <T> PlayerOptions(options: List<Pair<String, T>>, selected: T, choose: (T) -> Unit) {
    Row(
        Modifier.horizontalScroll(rememberScrollState()).padding(5.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        options.forEach { (label, value) ->
            Pill(label, selected == value) { choose(value) }
        }
    }
}

// Video and the translucent player controls always sit on a dark canvas.
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun PlayerCanvas(modifier: Modifier, content: @Composable BoxScope.() -> Unit) {
    MaterialTheme(colorScheme = androidx.tv.material3.darkColorScheme(primary = MaterialTheme.colorScheme.primary)) {
        CompositionLocalProvider(androidx.tv.material3.LocalContentColor provides Color.White) {
            Box(modifier.background(Color.Black), content = content)
        }
    }
}

/** Track name with its language when the label does not already say it. */
private fun tname(t: Track) = t.label.ifEmpty { "Track ${t.index}" }.let { n -> if (t.lang != null && !n.contains(t.lang, ignoreCase = true)) "$n · ${t.lang}" else n }

/** Small read-only card for a neighbouring channel: arrow hint, logo, number, name and the programme on now. */
@Composable
private fun ChannelChip(c: LiveChannel, arrow: String) {
    val t = System.currentTimeMillis()
    val now = c.slots.firstOrNull { it.start <= t && t < it.stop }?.title?.ifEmpty { null } ?: c.group.orEmpty()
    Row(Modifier.widthIn(max = 380.dp).background(Color(0xBB000000), androidx.compose.foundation.shape.RoundedCornerShape(8.dp)).padding(10.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(arrow, fontSize = 18.sp, color = Color(0xFFBBBBBB))
        if (c.logo != null) AsyncImage(c.logo, null, Modifier.size(44.dp).background(Color(0x22FFFFFF)), contentScale = ContentScale.Fit)
        Column {
            Text("CH ${c.label.ifEmpty { c.number.toString() }}", fontSize = 11.sp, color = Color(0xFFBBBBBB))
            Text(c.name, fontSize = 15.sp, maxLines = 1)
            if (now.isNotEmpty()) Text(now, fontSize = 12.sp, maxLines = 1, color = Color(0xFFDDDDDD))
        }
    }
}

/** Channel info banner: logo, number, what is on with a progress bar, what is next, and the clock. */
@Composable
private fun InfoBanner(c: LiveChannel, modifier: Modifier) {
    val t = System.currentTimeMillis()
    val now = c.slots.firstOrNull { it.start <= t && t < it.stop }
    val next = c.slots.firstOrNull { it.start >= (now?.stop ?: t) }
    val hm = java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT)
    fun at(ms: Long) = hm.format(java.util.Date(ms))
    Row(modifier.widthIn(max = 560.dp).background(Color(0xCC000000), androidx.compose.foundation.shape.RoundedCornerShape(8.dp)).padding(14.dp), horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
        if (c.logo != null) AsyncImage(c.logo, null, Modifier.size(56.dp).background(Color(0x22FFFFFF)), contentScale = ContentScale.Fit)
        Column(Modifier.weight(1f, fill = false), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text("CH ${c.label.ifEmpty { c.number.toString() }} · ${c.name}", fontSize = 12.sp, color = Color(0xFFBBBBBB), maxLines = 1)
            Text(now?.title?.ifEmpty { null } ?: c.group ?: "Live", fontSize = 18.sp, maxLines = 1)
            if (now != null && now.stop > now.start) {
                Box(Modifier.fillMaxWidth().height(4.dp).background(Color(0x33FFFFFF))) { Box(Modifier.fillMaxWidth(((t - now.start).toFloat() / (now.stop - now.start)).coerceIn(0f, 1f)).fillMaxHeight().background(Color(0xFFE50914))) }
                Text("${at(now.start)} – ${at(now.stop)}", fontSize = 12.sp, color = Color(0xFFBBBBBB))
            }
            if (next != null) Text("Next ${at(next.start)}  ${next.title}", fontSize = 13.sp, color = Color(0xFFDDDDDD), maxLines = 1)
        }
        Text(at(t), fontSize = 20.sp, color = Color(0xFFDDDDDD))
    }
}

/** Channel list over the video: D-pad scrolls, OK tunes, Back closes. Opens on the channel being watched. */
@OptIn(androidx.tv.material3.ExperimentalTvMaterial3Api::class)
@Composable
private fun ChannelList(all: List<LiveChannel>, currentId: Int, favs: Set<String>, recent: List<Int>, modifier: Modifier, onPick: (LiveChannel) -> Unit) {
    var cat by remember { mutableStateOf("All") }
    val byId = remember(all) { all.associateBy { it.id } }
    val choices = remember(all) { all.map(LiveChannel::choice) }
    val groups = remember(choices) { LiveSelection.categories(choices) }
    val cats = remember(groups, byId, favs, recent) {
        buildList {
            add("All")
            if (recent.count { it in byId } > 1) add("Recent")
            if (all.any { "l${it.id}" in favs }) add("Favourites")
            addAll(groups)
        }.distinct()
    }
    val category = cat.takeIf { it in cats } ?: "All"
    val view = remember(choices, category, favs, recent, currentId) {
        LiveSelection.view(choices, category, favs, recent, currentId)
    }
    val chans = remember(byId, view) { view.visible.mapNotNull(byId::get) }
    val ci = chans.indexOfFirst { it.id == view.selected }.coerceAtLeast(0)
    val state = remember(category) { androidx.compose.foundation.lazy.LazyListState(ci) }
    val fr = remember { androidx.compose.ui.focus.FocusRequester() }
    LaunchedEffect(Unit) { androidx.compose.runtime.withFrameNanos { }; runCatching { fr.requestFocus() } }
    val t = System.currentTimeMillis()
    Column(modifier.fillMaxHeight().width(440.dp).background(androidx.compose.ui.graphics.Brush.horizontalGradient(listOf(Color(0xEE000000), Color(0xEE000000), Color.Transparent))).padding(start = 48.dp, end = 24.dp, top = 24.dp, bottom = 24.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        androidx.compose.foundation.lazy.LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) { items(cats.size) { i -> Pill(cats[i], category == cats[i]) { cat = cats[i] } } }
        androidx.compose.foundation.lazy.LazyColumn(Modifier.weight(1f), state, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            items(chans.size, key = { chans[it].id }) { i ->
                val c = chans[i]
                Button(onClick = { onPick(c) }, modifier = if (i == ci) Modifier.fillMaxWidth().focusRequester(fr) else Modifier.fillMaxWidth()) {
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (c.logo != null) AsyncImage(c.logo, null, Modifier.size(32.dp), contentScale = ContentScale.Fit)
                        Text(c.label.ifEmpty { c.number.toString() }, fontSize = 13.sp, color = Color(0xFFBBBBBB), modifier = Modifier.width(36.dp))
                        Column { Text(c.name, fontSize = 14.sp, maxLines = 1); Text(c.slots.firstOrNull { it.start <= t && t < it.stop }?.title ?: c.group.orEmpty(), fontSize = 11.sp, maxLines = 1, color = Color(0xFFBBBBBB)) }
                    }
                }
            }
        }
    }
}

/** Give the pending playlist time to finish in the same server session. */
private class PictureSubtitleLoadPolicy : DefaultLoadErrorHandlingPolicy() {
    override fun getRetryDelayMsFor(info: LoadErrorHandlingPolicy.LoadErrorInfo): Long {
        val response = info.exception as? HttpDataSource.InvalidResponseCodeException
        if (response?.responseCode == 503 && response.headerFields.entries.any { header ->
                // HttpURLConnection uses a null key for the HTTP status line.
                val name: String? = header.key
                name.equals("Retry-After", ignoreCase = true) && "1" in header.value
            }) {
            return if (info.errorCount < 3) 1_000 else C.TIME_UNSET
        }
        return super.getRetryDelayMsFor(info)
    }
}

private fun transportTime(seconds: Double): String {
    val total = seconds.toLong().coerceAtLeast(0)
    val hours = total / 3600
    val minutes = total / 60 % 60
    val remainder = total % 60
    return if (hours > 0) "%d:%02d:%02d".format(hours, minutes, remainder) else "%d:%02d".format(minutes, remainder)
}

@Composable
private fun BoxScope.AudioNowPlaying(
    item: Item, artwork: String?, byline: String, position: Double, duration: Double?,
    next: Item?, onNext: (Item) -> Unit, queue: List<Item>, owner: Api.PlaybackOwner,
) {
    var queueOpen by remember { mutableStateOf(false) }
    var saved by remember(item) { mutableStateOf(item.watchlist) }
    var updating by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    if (queueOpen && queue.isNotEmpty()) {
        val current = queue.indexOfFirst { it.id == item.id && it.source?.owner == item.source?.owner }
        PickerDialog("Play queue", queue.mapIndexed { index, track ->
            index.toString() to listOfNotNull(track.title, track.artist).joinToString("  ·  ")
        }, current.toString(), { queueOpen = false }) { index ->
            queueOpen = false
            queue.getOrNull(index.toInt())?.let(onNext)
        }
    }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val inset = maxWidth * 0.48f + 5.dp
        val coverSize = minOf(maxWidth * 0.36f, (maxHeight * 0.64f))
        val coverShape = RoundedCornerShape(TvDesign.radius)
        Box(Modifier.align(Alignment.CenterStart).padding(start = TvDesign.gutter + 18.dp)
            .size(coverSize).clip(coverShape)
            .background(androidx.compose.ui.graphics.Brush.linearGradient(listOf(Color(0xFF1B3157), Color(0xFF29253E)))),
            contentAlignment = Alignment.Center) {
            AsyncImage(artwork, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
            if (artwork == null) Text("♫", fontSize = 72.sp, color = Color.White.copy(alpha = 0.7f))
        }
        Column(Modifier.align(Alignment.TopStart).padding(start = inset, top = maxHeight * 0.16f, end = TvDesign.gutter),
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("NOW PLAYING", fontSize = 12.sp, letterSpacing = 1.8.sp, color = Color(0xFFC0CCDD), fontWeight = FontWeight.Bold)
            Text(item.title, fontSize = 34.sp, lineHeight = 36.sp, maxLines = 2, fontWeight = FontWeight.Bold, color = Color.White)
            if (byline.isNotBlank()) Text(byline, fontSize = 16.sp, maxLines = 1, color = Color(0xFFC0CCDD))
        }
        if (duration != null) Row(
            Modifier.align(Alignment.BottomStart).fillMaxWidth().padding(start = inset, end = TvDesign.gutter, bottom = 268.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(transportTime(position), fontSize = 13.sp, color = Color.White)
            Text(transportTime(duration), fontSize = 13.sp, color = Color.White)
        }
        Row(Modifier.align(Alignment.BottomStart).padding(start = inset, end = TvDesign.gutter, bottom = 104.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            if (item.type == "track" && item.id > 0) {
                Pill(if (failed) "Retry save" else if (saved) "♥ Saved" else "♡ Save", selected = saved) {
                    if (!updating) {
                        updating = true
                        scope.launch {
                            try {
                                Api.setWatchlist(owner, item.id, !saved)
                                saved = !saved
                                failed = false
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                                failed = true
                            } finally {
                                updating = false
                            }
                        }
                    }
                }
            }
            if (queue.isNotEmpty()) Pill("Queue  ·  " + queue.size) { queueOpen = true }
        }
        next?.let { candidate ->
            DetailButton("Up next   ·   ${candidate.title}   ›", { onNext(candidate) },
                Modifier.align(Alignment.BottomStart).padding(start = inset, end = TvDesign.gutter, bottom = 45.dp))
        }
    }
}
