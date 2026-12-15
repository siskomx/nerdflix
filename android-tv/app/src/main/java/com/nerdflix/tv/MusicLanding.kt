package com.nerdflix.tv

import android.content.Context
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

private fun Api.PlaybackOwner.musicPlayKey(id: Int): String? {
    val source = connection?.owner ?: return null
    return "${source.serverId}/${source.profileId}/$id"
}

internal fun recordMusicPlay(context: Context, item: Item) {
    val key = Api.playbackOwner(item).musicPlayKey(item.id) ?: return
    val prefs = context.getSharedPreferences("music_plays", Context.MODE_PRIVATE)
    prefs.edit().putInt(key, (prefs.getInt(key, 0) + 1).coerceAtMost(1_000_000)).apply()
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun MusicLanding(
    onAlbum: (Album) -> Unit,
    onPlay: (Item, List<Item>) -> Unit,
    onTab: (String) -> Unit,
    onNowPlaying: (() -> Unit)? = null,
) {
    val owner = remember { Api.mediaOwner("music", "") }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val stateKey = owner.musicPlayKey(0) ?: "music"
    var artists by rememberSaveable(stateKey) { mutableStateOf(false) }
    var artist by rememberSaveable(stateKey) { mutableStateOf<String?>(null) }
    var notice by remember(stateKey) { mutableStateOf("") }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        val cardWidth = (maxWidth - TvDesign.gutter * 2 - TvDesign.gap * 3) / 4
        Load(stateKey, {
            coroutineScope {
                val history = async {
                    try { Api.items("/api/history").filter { it.isAudioTrack } }
                    catch (e: CancellationException) { throw e }
                    catch (e: Api.Unauthorized) { throw e }
                    catch (_: Exception) { emptyList() }
                }
                Api.albums() to history.await()
            }
        }) { (albums, history) ->
            val byAlbum = remember(albums) { albums.associateBy { it.artist to it.album } }
            val prefs = remember(context) { context.getSharedPreferences("music_plays", Context.MODE_PRIVATE) }
            val recent = history.mapNotNull { track ->
                byAlbum[(track.artist ?: "Unknown artist") to (track.album ?: "Unknown album")]
            }.distinctBy { it.key }.take(4)
            val repeat = history.map { track ->
                track to (Api.playbackOwner(track).musicPlayKey(track.id)?.let { prefs.getInt(it, 0) } ?: 0)
            }.filter { it.second > 1 }.sortedByDescending { it.second }.take(8).map { it.first }
            fun play(album: Album?, track: Item? = null) {
                notice = ""
                scope.launch {
                    try {
                        val tracks = album?.let { Api.albumTracks(it.key) }.orEmpty()
                        val first = track?.let { t -> tracks.firstOrNull { it.id == t.id } ?: t } ?: tracks.firstOrNull()
                        if (first != null) onPlay(first, tracks.ifEmpty { listOf(first) })
                        else notice = "No tracks are available for this album."
                    } catch (e: CancellationException) { throw e }
                    catch (_: Api.Unauthorized) { Api.onSignedOut?.invoke() }
                    catch (e: Exception) { notice = loadFailureMessage(e) }
                }
            }
            LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(TvDesign.gutter, 14.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp)) {
                item("heading") {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("Music", Modifier.weight(1f), fontWeight = FontWeight.Bold, fontSize = TvDesign.title)
                        if (onNowPlaying != null) Pill("♫  Now playing", onClick = onNowPlaying)
                    }
                }
                item("navigation") {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Pill("Listen now", selected = !artists) { artists = false; artist = null }
                        Pill("Albums") { onTab("Albums") }
                        Pill("Artists", selected = artists) { artists = true }
                        Pill("Playlists") { onTab("Playlists") }
                        Pill("Podcasts") { onTab("Podcasts") }
                    }
                }
                if (notice.isNotEmpty()) item("notice") { Text(notice, color = TvMuted) }
                if (artists) {
                    val selected = artist
                    if (selected == null) items(albums.map { it.artist }.distinct(), key = { it }) { name ->
                        Button(onClick = { artist = name }, modifier = Modifier.fillMaxWidth()) { Text(name) }
                    } else {
                        item("artist") { Pill("←  Artists") { artist = null } }
                        items(albums.filter { it.artist == selected }.chunked(4)) { titles ->
                            Row(horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
                                titles.forEach { album ->
                                    HomeCard(album.album, album.art?.let { owner.absolute(it) }, stateKey, album.key, album.artist,
                                        square = true, width = cardWidth, onPlay = { play(album) }) { onAlbum(album) }
                                }
                            }
                        }
                    }
                    if (albums.isEmpty()) item("empty") { Text("No music yet.", color = TvMuted) }
                } else {
                    item("recent") {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(if (recent.isEmpty()) "From your library" else "Recently played", fontSize = TvDesign.section, fontWeight = FontWeight.Bold)
                            if (albums.isEmpty()) Text("No music yet.", color = TvMuted)
                            Row(horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
                                recent.ifEmpty { albums.take(4) }.forEach { album ->
                                    HomeCard(album.album, album.art?.let { owner.absolute(it) }, stateKey, album.key, album.artist,
                                        square = true, width = cardWidth, onPlay = { play(album) }) { onAlbum(album) }
                                }
                            }
                        }
                    }
                    if (repeat.isNotEmpty()) {
                        item("repeat") { Text("On repeat", fontSize = TvDesign.section, fontWeight = FontWeight.Bold) }
                        items(repeat, key = { it.id }) { track ->
                            Button(onClick = { play(byAlbum[track.artist to track.album], track) },
                                modifier = Modifier.fillMaxWidth()) {
                                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                    Text("♫")
                                    Text(track.title, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    Text(listOfNotNull(track.artist, track.duration?.takeIf { it > 0 }?.toInt()?.let {
                                        "%d:%02d".format(it / 60, it % 60)
                                    }).joinToString("  ·  "), color = TvMuted)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
