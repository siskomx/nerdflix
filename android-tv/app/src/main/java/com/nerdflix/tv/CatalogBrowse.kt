package com.nerdflix.tv

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.CardDefaults
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import kotlinx.coroutines.CancellationException

private val browseStates = mutableMapOf<String, LazyListState>()

private fun Api.PlaybackOwner.browseKey(tab: String): String =
    connection?.owner?.let { "$tab/${it.serverId}/${it.profileId}" } ?: tab

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun MoviesWall(movies: List<Item>, query: String, newest: Boolean, showCollections: Boolean,
    onOpen: (Item) -> Unit, onPlay: (Item) -> Unit) {
    val owner = remember { Api.mediaOwner("movies", "") }
    val stateKey = owner.browseKey("movies/$query")
    var selectedCollection by remember(stateKey) { mutableStateOf<HomeRow?>(null) }
    var collections by remember(stateKey) { mutableStateOf(emptyList<HomeRow>()) }
    LaunchedEffect(showCollections) {
        if (showCollections) {
            try {
                collections = Api.home(owner).rows.filter { it.key.startsWith("collections/") }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Collections are optional. Keep the movie catalogue available on older hosts.
            }
        }
    }
    BoxWithConstraints(Modifier.fillMaxSize().padding(horizontal = TvDesign.gutter)) {
        val columns = ((maxWidth.value + 12f) / 138f).toInt().coerceAtLeast(1)
        val rows = movies.chunked(columns)
        val displayCollections = showCollections && collections.isNotEmpty()
        LazyColumn(Modifier.fillMaxSize(), browseStates.getOrPut(stateKey) { LazyListState() },
            contentPadding = PaddingValues(vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            item("heading") {
                Text(if (newest) "Recently added" else "All movies", fontSize = TvDesign.section, fontWeight = FontWeight.Bold)
            }
            items(rows.size, key = { "movies/$it" }) { index ->
                Row(horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
                    rows[index].forEach { movie ->
                        Box(Modifier.weight(1f)) {
                            HomeCard(movie.title, Api.image(movie), stateKey, "movie/${movie.id}",
                                onPlay = { onPlay(movie) }, onClick = { onOpen(movie) }, width = null)
                        }
                    }
                    repeat(columns - rows[index].size) { Spacer(Modifier.weight(1f)) }
                }
                if (index == 0 && displayCollections) {
                    Column(Modifier.padding(top = 18.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Collections", fontSize = TvDesign.section, fontWeight = FontWeight.Bold)
                        LazyRow(contentPadding = PaddingValues(vertical = 4.dp),
                            horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
                            items(collections, key = { it.key }) { row ->
                                HomeCard(row.title, row.items.firstNotNullOfOrNull { it.landscape(owner) },
                                    stateKey, row.key, facts = "${row.items.size} titles", landscape = true) {
                                    selectedCollection = row
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    selectedCollection?.let { row ->
        PickerDialog(row.title, row.items.map { it.id.toString() to it.label }, "",
            onDismiss = { selectedCollection = null }) { id ->
            selectedCollection = null
            row.items.firstOrNull { it.id.toString() == id }?.let(onOpen)
        }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun SeriesWall(shows: List<Show>, onPlay: ((Item) -> Unit)?, onShow: (String) -> Unit) {
    val owner = remember { Api.mediaOwner("home", "") }
    val stateKey = owner.browseKey("series")
    var continuation by remember(stateKey) { mutableStateOf<Item?>(null) }
    LaunchedEffect(stateKey) {
        if (onPlay != null) {
            try {
                continuation = Api.home(owner).rows.firstOrNull { it.key == "continueWatching" }?.items
                    ?.firstOrNull { it.season != null }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Series remain browsable when the Continue feed is unavailable.
            }
        }
    }
    BoxWithConstraints(Modifier.fillMaxSize().padding(horizontal = TvDesign.gutter)) {
        val columns = ((maxWidth.value + 12f) / 205f).toInt().coerceAtLeast(1)
        val resume = continuation
        val rows = shows.chunked(columns)
        LazyColumn(Modifier.fillMaxSize(), browseStates.getOrPut(stateKey) { LazyListState() },
            contentPadding = PaddingValues(vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(15.dp)) {
            item("title") { Text("Series", fontSize = TvDesign.title, fontWeight = FontWeight.Bold) }
            if (resume != null && onPlay != null) item("continue") {
                val key = "episode/${resume.id}"
                Card(onClick = { FocusMemory.remember(stateKey, key); onPlay(resume) },
                    scale = CardDefaults.scale(focusedScale = 1.01f),
                    modifier = FocusMemory.modifier(stateKey, key).fillMaxWidth().heightIn(min = 132.dp)) {
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterStart) {
                        CinematicBackdrop(resume.landscape(owner), Modifier.matchParentSize())
                        Column(Modifier.fillMaxWidth(.62f).padding(horizontal = 24.dp, vertical = 20.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(if (resume.nextUp) "Next episode" else "Continue Watching", fontSize = 12.sp, color = TvMuted)
                            Text(resume.title, fontSize = 31.sp, fontWeight = FontWeight.Bold, maxLines = 2,
                                lineHeight = 34.sp, overflow = TextOverflow.Ellipsis)
                            Text(listOfNotNull("S${resume.season} E${resume.episode}", resume.continueLabel()).joinToString("  ·  "),
                                fontSize = 13.sp, color = TvMuted)
                            resume.homeProgress()?.let { HomeProgress(it, Modifier.fillMaxWidth(.7f)) }
                        }
                    }
                }
            }
            item("heading") {
                Text(if (resume == null) "All series" else "More series", fontSize = TvDesign.section, fontWeight = FontWeight.Bold)
                if (shows.isEmpty()) Text("No shows yet.", color = TvMuted)
            }
            items(rows.size, key = { "series/$it" }) { index ->
                Row(horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
                    rows[index].forEach { show ->
                        Box(Modifier.weight(1f)) {
                            HomeCard(show.title, owner.image(show.backdrop, "w780"), stateKey, "show/${show.key}",
                                "${show.seasons} season${if (show.seasons == 1) "" else "s"}", landscape = true, width = null) {
                                onShow(show.key)
                            }
                        }
                    }
                    repeat(columns - rows[index].size) { Spacer(Modifier.weight(1f)) }
                }
            }
        }
    }
}
