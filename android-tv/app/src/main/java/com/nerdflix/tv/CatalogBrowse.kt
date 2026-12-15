package com.nerdflix.tv

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.activity.compose.BackHandler
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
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
    var seeMore by rememberSaveable(stateKey) { mutableStateOf(false) }
    val moreFocus = remember { FocusRequester() }
    val gridFocus = remember { FocusRequester() }
    var restorePreview by remember { mutableStateOf(false) }
    fun select(movie: Item) = if (movie.opensDetails()) onOpen(movie) else onPlay(movie)
    var selectedCollection by remember(stateKey) { mutableStateOf<HomeRow?>(null) }
    BackHandler(enabled = seeMore && selectedCollection == null) {
        seeMore = false
        restorePreview = true
    }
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
        val preview = newest && !seeMore
        val gridStateKey = if (preview) "$stateKey/preview" else stateKey
        val gridState = browseStates.getOrPut(gridStateKey) { LazyListState() }
        val displayCollections = preview && showCollections && collections.isNotEmpty()
        LaunchedEffect(seeMore, restorePreview) {
            if (seeMore) {
                withFrameNanos { }
                runCatching { gridFocus.requestFocus() }
            } else if (restorePreview) {
                gridState.scrollToItem(0)
                withFrameNanos { }
                runCatching { moreFocus.requestFocus() }
                restorePreview = false
            }
        }
        LazyColumn(Modifier.fillMaxSize(), gridState,
            contentPadding = PaddingValues(vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            item("heading") {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(if (preview) "Recently added" else "All movies", Modifier.weight(1f),
                        fontSize = TvDesign.section, fontWeight = FontWeight.Bold)
                    if (preview && rows.size > 1) Pill("See more ›", modifier = Modifier.focusRequester(moreFocus)) {
                        seeMore = true
                        restorePreview = false
                    }
                    if (seeMore) Pill("Recently added", modifier = Modifier.focusRequester(gridFocus)) {
                        seeMore = false
                        restorePreview = true
                    }
                }
            }
            items(if (preview) rows.size.coerceAtMost(1) else rows.size, key = { "movies/$it" }) { index ->
                Row(horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
                    rows[index].forEach { movie ->
                        Box(Modifier.weight(1f)) {
                            HomeCard(movie.title, Api.image(movie), gridStateKey, "movie/${movie.id}",
                                progress = movie.homeProgress().takeIf { !movie.opensDetails() },
                                badge = movie.continueLabel().takeIf { !movie.opensDetails() },
                                onPlay = { onPlay(movie) }, onClick = { select(movie) }, width = null)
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
            row.items.firstOrNull { it.id.toString() == id }?.let(::select)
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
    var genre by rememberSaveable(stateKey) { mutableStateOf("") }
    var sort by rememberSaveable(stateKey) { mutableStateOf("az") }
    var picker by remember { mutableStateOf("") }
    val genres = remember(shows) { shows.flatMap { it.genres }.filter { it.isNotBlank() }.distinct().sorted() }
    val sorts = listOf("az" to "A–Z", "newest" to "Release year", "episodes" to "Most episodes")
    val filtered = remember(shows, genre, sort) {
        val matched = shows.filter { genre.isEmpty() || genre in it.genres }
        when (sort) {
            "newest" -> matched.sortedByDescending { it.year }
            "episodes" -> matched.sortedByDescending { it.episodes }
            else -> matched.sortedBy { it.title.lowercase() }
        }
    }
    if (picker == "filters") PickerDialog("Sort & filter", listOf("sort" to "Sort series", "genre" to "Genre")
        .filter { it.first != "genre" || genres.isNotEmpty() }, "sort", { picker = "" }) { picker = it }
    if (picker == "sort") PickerDialog("Sort series", sorts, sort, { picker = "" }) {
        sort = it
        picker = ""
    }
    if (picker == "genre") PickerDialog("Genre", listOf("" to "All genres") + genres.map { it to it }, genre, { picker = "" }) {
        genre = it
        picker = ""
    }
    val filteredState = "$stateKey/$genre/$sort"
    BoxWithConstraints(Modifier.fillMaxSize().padding(horizontal = TvDesign.gutter)) {
        val columns = ((maxWidth.value + 12f) / 205f).toInt().coerceAtLeast(1)
        val resume = continuation
        val rows = filtered.chunked(columns)
        LazyColumn(Modifier.fillMaxSize(), browseStates.getOrPut(filteredState) { LazyListState() },
            contentPadding = PaddingValues(vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(15.dp)) {
            item("title") {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("Series", Modifier.weight(1f), fontSize = TvDesign.title, fontWeight = FontWeight.Bold)
                    Pill("Sort & filter") { picker = "filters" }
                }
            }
            if (genres.isNotEmpty()) item("genres") {
                val firstGenre = remember { FocusRequester() }
                LazyRow(Modifier.enterAtFirst(firstGenre), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    item { Pill("All", selected = genre.isEmpty(), modifier = Modifier.focusRequester(firstGenre)) { genre = "" } }
                    items(genres) { name -> Pill(name, selected = name == genre) { genre = name } }
                }
            }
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
                            val series = shows.firstOrNull { it.key == resume.showKey }
                            Text(series?.title ?: resume.title, fontSize = 31.sp, fontWeight = FontWeight.Bold, maxLines = 2,
                                lineHeight = 34.sp, overflow = TextOverflow.Ellipsis)
                            Text(listOfNotNull("S${resume.season} E${resume.episode}", resume.title.takeIf { series != null && it != series.title },
                                resume.continueLabel()).joinToString("  ·  "),
                                fontSize = 13.sp, color = TvMuted)
                            resume.homeProgress()?.let { HomeProgress(it, Modifier.fillMaxWidth(.7f)) }
                        }
                    }
                }
            }
            item("heading") {
                Text(if (resume == null) "All series" else "More series", fontSize = TvDesign.section, fontWeight = FontWeight.Bold)
                if (filtered.isEmpty()) Text(if (genre.isEmpty()) "No shows yet." else "No series match this genre.", color = TvMuted)
            }
            items(rows.size, key = { "series/$it" }) { index ->
                Row(horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
                    rows[index].forEach { show ->
                        Box(Modifier.weight(1f)) {
                            HomeCard(show.title, owner.image(show.backdrop, "w780") ?: owner.image(show.poster), filteredState, "show/${show.key}",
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
