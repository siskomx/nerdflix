package com.nerdflix.tv

import androidx.compose.animation.Crossfade
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.CardDefaults
import androidx.tv.material3.Glow
import androidx.compose.foundation.lazy.LazyListState
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import coil.compose.AsyncImage
import kotlinx.coroutines.delay

private val homeState = LazyListState() // survives leaving Home, so Back returns to the same rail
private val rowStates = mutableMapOf<String, LazyListState>() // each rail's own scroll, same reason

/** Rails of posters; the D-pad moves between cards, OK plays. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun HomeScreen(onPlay: (Item) -> Unit, onShow: (String) -> Unit, onSignedOut: () -> Unit = {}) {
    var home by remember { mutableStateOf<Home?>(null) }
    var error by remember { mutableStateOf("") }
    LaunchedEffect(Unit) {
        try { home = Api.home() }
        catch (e: Api.Unauthorized) { onSignedOut() }
        catch (e: Exception) { error = "Can't load the library (${e.message})." }
    }
    val h = home
    if (h == null && error.isEmpty()) { Skeleton(); return }
    if (h == null) { Box(Modifier.fillMaxSize().padding(48.dp)) { Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text(error)
        Button(onClick = { Api.onChangeServer?.invoke() }) { Text("Change server address") }
    } }; return }
    val rails = listOf("Continue watching" to h.continueWatching, "Recently added" to h.recentlyAdded) + h.because.map { "Because you watched ${it.because}" to it.items } + listOf("Movies" to h.movies).filter { it.second.isNotEmpty() }
    LazyColumn(Modifier.fillMaxSize(), homeState, contentPadding = PaddingValues(horizontal = 48.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(24.dp)) {
        val lead = (h.continueWatching + h.recentlyAdded + h.movies).distinctBy { it.id }.take(12)
        if (lead.isNotEmpty()) item {
            Coverflow(lead.map { m -> CoverItem("h${m.id}", m.label, listOfNotNull(m.year?.toString(), m.rating?.takeIf { it > 0 }?.let { "★ %.1f".format(it) }, m.duration?.takeIf { it > 0 }?.let { "${(it / 60).toInt()} min" }).joinToString(" · "), Api.image(m.poster), onPlay = { onPlay(m) }) }, "home")
        }
        if (rails.isEmpty()) item { Text("Nothing here yet. Scan your library in the web app.") }
        items(rails) { (title, list) ->
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(title, fontSize = 22.sp)
                LazyRow(state = rowStates.getOrPut(title) { LazyListState() }, horizontalArrangement = Arrangement.spacedBy(16.dp)) { items(list, key = { it.id }) { Poster(it.label, it.poster, "$title/${it.id}", listOfNotNull(it.year?.toString(), it.rating?.takeIf { r -> r > 0 }?.let { r -> "★ %.1f".format(r) }, it.duration?.takeIf { d -> d > 0 }?.let { d -> "${(d / 60).toInt()} min" }).joinToString(" · ")) { onPlay(it) } } }
            }
        }
        if (h.shows.isNotEmpty()) item {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Shows", fontSize = 22.sp)
                LazyRow(state = rowStates.getOrPut("Shows") { LazyListState() }, horizontalArrangement = Arrangement.spacedBy(16.dp)) { items(h.shows, key = { it.key }) { Poster(it.title, it.poster, "Shows/${it.key}") { onShow(it.key) } } }
            }
        }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun Poster(label: String, poster: String?, memoryKey: String, facts: String = "", onClick: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    Column(Modifier.width(150.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Card(onClick = { FocusMemory.remember("home", memoryKey); onClick() }, glow = CardDefaults.glow(focusedGlow = Glow(Color(0x99D32F42), 14.dp)), scale = CardDefaults.scale(focusedScale = 1.08f), modifier = FocusMemory.modifier("home", memoryKey).onFocusChanged { focused = it.hasFocus }.height(225.dp).fillMaxWidth()) {
            AsyncImage(Api.image(poster), label, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        }
        Text(label, fontSize = 13.sp, maxLines = 2, color = if (focused) Color.White else Color(0xFFDDDDDD))
        if (focused && facts.isNotEmpty()) Text(facts, fontSize = 11.sp, color = Color(0xFFAAAAAA), maxLines = 1)
    }
}
