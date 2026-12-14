package com.nerdflix.tv

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy.LoadErrorInfo
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val DIM = Color(0xFFAAAAAA)

/** Subscribed podcasts and LibriVox books, plus a LibriVox search (public-domain audiobooks) with an Add button per result. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun PodcastsTab(onOpen: (Int) -> Unit) {
    var q by remember { mutableStateOf("") }
    var found by remember { mutableStateOf<List<LibriBook>>(emptyList()) }
    var msg by remember { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    LaunchedEffect(q) {
        if (q.trim().length < 3) { found = emptyList(); return@LaunchedEffect }
        delay(500)
        found = runCatching { Api.librivox(q.trim()) }.getOrDefault(emptyList())
    }
    Load("podcasts", { Api.podcasts() }) { list ->
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            item {
                BasicTextField(q, { q = it }, Modifier.fillMaxWidth().background(Color(0xFF222222)).padding(14.dp),
                    textStyle = TextStyle(color = Color.White, fontSize = 20.sp), cursorBrush = SolidColor(Color.White), singleLine = true,
                    decorationBox = { inner -> if (q.isEmpty()) Text("Search LibriVox audiobooks (public domain)…", color = DIM, fontSize = 20.sp); inner() })
                if (msg.isNotEmpty()) Text(msg, color = DIM, modifier = Modifier.padding(top = 8.dp))
            }
            items(found, key = { "f" + it.rss }) { b ->
                Button(onClick = { scope.launch { msg = "Adding…"; msg = runCatching { onOpen(Api.subscribe(b.rss)); "" }.getOrElse { "Could not add: ${it.message}" } } }, modifier = Modifier.fillMaxWidth()) {
                    Text("+ ${b.title}${if (b.author.isNotEmpty()) " · " + b.author else ""}  (${b.time})", fontSize = 16.sp, modifier = Modifier.fillMaxWidth())
                }
            }
            if (list.isEmpty()) item { Text("No podcasts yet. Search LibriVox above, or add a feed in the web app.", color = DIM) }
            items(list, key = { "p" + it.id }) { p -> Button(onClick = { onOpen(p.id) }, modifier = Modifier.fillMaxWidth()) { Text(p.title, fontSize = 18.sp, modifier = Modifier.fillMaxWidth()) } }
        }
    }
}

/** One podcast or audiobook: episodes in the server's order; OK plays, the bar below has -30 s / play-pause / +30 s. Position is saved per profile. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun PodcastScreen(id: Int, initialEpisode: Int? = null) {
    val ctx = LocalContext.current
    val owner = remember(id) { Api.playbackOwner() }
    val player = remember(id) {
        val policy = object : DefaultLoadErrorHandlingPolicy() {
            override fun getRetryDelayMsFor(info: LoadErrorInfo): Long =
                if (isRejectedEpisodeLink(info.exception)) C.TIME_UNSET else super.getRetryDelayMsFor(info)
        }
        val sources = DefaultMediaSourceFactory(ctx).setLoadErrorHandlingPolicy(policy)
        ExoPlayer.Builder(ctx).setMediaSourceFactory(sources).build()
    }
    var cur by remember(id) { mutableStateOf<PodEpisode?>(null) }
    var playing by remember(id) { mutableStateOf(false) }
    var selection by remember(id) { mutableIntStateOf(0) }
    var renewed by remember(id) { mutableStateOf(false) }
    var renewal by remember(id) { mutableStateOf<Job?>(null) }
    val links = remember(id) { mutableMapOf<Int, String>() }
    val scope = rememberCoroutineScope()
    DisposableEffect(player) {
        val l = object : Player.Listener {
            override fun onIsPlayingChanged(p: Boolean) { playing = p }

            override fun onPlayerError(error: PlaybackException) {
                val episode = cur ?: return
                if (renewed || Api.token != owner.credential || !isRejectedEpisodeLink(error)) return
                renewed = true
                val observedSelection = selection
                renewal = scope.launch {
                    val fresh = try { Api.podcast(id) }
                    catch (e: CancellationException) { throw e }
                    catch (_: Exception) { return@launch }
                    if (selection != observedSelection || Api.token != owner.credential) return@launch
                    fresh.episodes.forEach { links[it.id] = it.src }
                    val src = fresh.episodes.firstOrNull { it.id == episode.id }?.src ?: return@launch
                    player.setMediaItem(MediaItem.fromUri(Api.absolute(src)), player.currentPosition)
                    player.prepare()
                }
            }
        }
        player.addListener(l)
        onDispose {
            renewal?.cancel()
            val e = cur
            if (e != null && player.duration > 0) { val t = player.currentPosition / 1000.0; val d = player.duration / 1000.0; Thread { runCatching { kotlinx.coroutines.runBlocking { Api.saveEpisodeProgress(owner, e.id, t, d) } } }.start() }
            player.removeListener(l); player.release()
        }
    }
    LaunchedEffect(cur?.id) { // save the position every 10 s while an episode is loaded
        val e = cur ?: return@LaunchedEffect
        while (true) { delay(10_000); if (player.duration > 0) runCatching { Api.saveEpisodeProgress(owner, e.id, player.currentPosition / 1000.0, player.duration / 1000.0) } }
    }
    Load(id, { Api.podcast(id) }) { p ->
        fun play(e: PodEpisode) {
            val o = cur
            if (o != null && player.duration > 0) { val t = player.currentPosition / 1000.0; val d = player.duration / 1000.0; scope.launch { runCatching { Api.saveEpisodeProgress(owner, o.id, t, d) } } }
            renewal?.cancel()
            selection++
            renewed = false
            cur = e
            val start = e.pos?.takeIf { it > 5 && (e.pdur == null || it < e.pdur - 5) } ?: 0.0
            val src = links[e.id] ?: e.src
            player.setMediaItem(MediaItem.fromUri(Api.absolute(src)), (start * 1000).toLong())
            player.prepare()
            player.playWhenReady = true
        }
        LaunchedEffect(p.id, initialEpisode) {
            if (cur == null) p.episodes.firstOrNull { it.id == initialEpisode }?.let { play(it) }
        }
        Column(Modifier.fillMaxSize()) {
            Text(p.title, fontSize = 26.sp, modifier = Modifier.padding(horizontal = 48.dp, vertical = 12.dp), maxLines = 2)
            LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(horizontal = 48.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                items(p.episodes, key = { it.id }) { e ->
                    Button(onClick = { play(e) }, modifier = Modifier.fillMaxWidth()) {
                        val done = e.pdur != null && e.pos != null && e.pos > e.pdur - 30
                        Text((if (cur?.id == e.id) "▶ " else if (done) "✓ " else "") + e.title + (e.pos?.takeIf { !done && it > 5 }?.let { "  ·  resume ${fmt(it)}" } ?: ""), fontSize = 16.sp, modifier = Modifier.fillMaxWidth())
                    }
                }
            }
            Row(Modifier.fillMaxWidth().background(Color(0xFF181818)).padding(horizontal = 48.dp, vertical = 10.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(cur?.title ?: "Pick an episode", Modifier.weight(1f), maxLines = 1, fontSize = 16.sp)
                Button(onClick = { player.seekTo((player.currentPosition - 30_000).coerceAtLeast(0)) }) { Text("−30 s") }
                Button(onClick = { if (player.isPlaying) player.pause() else player.play() }) { Text(if (playing) "Pause" else "Play") }
                Button(onClick = { player.seekTo(player.currentPosition + 30_000) }) { Text("+30 s") }
            }
        }
    }
}

private fun isRejectedEpisodeLink(error: Throwable) =
    generateSequence(error) { it.cause }.any { it is HttpDataSource.InvalidResponseCodeException && it.responseCode == 401 }

private fun fmt(s: Double): String { val t = s.toInt(); return if (t >= 3600) "%d:%02d:%02d".format(t / 3600, t % 3600 / 60, t % 60) else "%d:%02d".format(t / 60, t % 60) }
