package com.nerdflix.tv

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.ButtonDefaults
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Text
import coil.compose.AsyncImage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import java.net.URLEncoder

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun SearchTab(onPlay: (Item) -> Unit, onShow: (String) -> Unit, onMovie: (Item) -> Unit = onPlay, onSearchLibraries: ((String) -> Unit)? = null, remoteSearch: Pair<String, String>? = null) {
    var query by rememberSaveable { mutableStateOf("") }
    var recent by rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    var previousResult by rememberSaveable { mutableStateOf<String?>(null) }
    var genre by rememberSaveable { mutableStateOf("") }
    var discovery by remember { mutableStateOf(listOf<Item>()) }
    var genres by remember { mutableStateOf(listOf<String>()) }
    var found by remember { mutableStateOf(Found()) }
    var resolved by remember { mutableStateOf<Pair<String, String>?>(null) }
    var error by remember { mutableStateOf("") }
    val term = query.trim()
    val request = term to genre
    LaunchedEffect(Unit) {
        try {
            val home = Api.home(Api.mediaOwner("search", ""))
            discovery = (home.lead + home.rows.flatMap { it.items })
                .filter { it.type in setOf("movie", "episode") }.distinctBy { it.id }.take(6)
        } catch (cancel: CancellationException) { throw cancel }
        catch (signedOut: Api.Unauthorized) { Api.onSignedOut?.invoke() }
        catch (_: Exception) { }
    }
    LaunchedEffect(Unit) {
        try { genres = Api.movieFacets().genres }
        catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { }
    }
    LaunchedEffect(request) {
        error = ""
        if (term.length < 2 && genre.isEmpty()) return@LaunchedEffect
        if (genre.isEmpty()) delay(350)
        try {
            found = if (genre.isNotEmpty()) {
                Found(items = Api.movies("&genre=${URLEncoder.encode(genre, "UTF-8")}&sort=az"))
            } else Api.search(term)
            resolved = request
        } catch (cancel: CancellationException) { throw cancel }
        catch (signedOut: Api.Unauthorized) { Api.onSignedOut?.invoke() }
        catch (failure: Exception) {
            error = loadFailureMessage(failure)
            found = Found()
            resolved = request
        }
    }
    fun change(text: String) { query = text; genre = ""; previousResult = null }
    var appliedRemoteSearch by rememberSaveable { mutableStateOf<String?>(null) }
    LaunchedEffect(remoteSearch) {
        if (remoteSearch != null && remoteSearch.first != appliedRemoteSearch) {
            appliedRemoteSearch = remoteSearch.first
            change(remoteSearch.second)
        }
    }
    fun select(key: String, action: () -> Unit) {
        previousResult = key
        if (term.length >= 2 && genre.isEmpty()) recent = ArrayList((listOf(term) + recent.filterNot { it.equals(term, true) }).take(3))
        action()
    }
    fun cell(item: Item): Cell {
        val owner = Api.playbackOwner(item)
        val art = if (item.type == "track") item.art?.let(owner::absolute)
            else item.backdrop?.let { owner.image(it, "w780") } ?: Api.image(item)
        return Cell("i${item.id}", item.label, when (item.type) {
            "movie" -> "Film"
            "episode" -> "Episode"
            "track" -> "Music"
            else -> null
        }, art) { select("i${item.id}") { if (item.opensDetails()) onMovie(item) else onPlay(item) } }
    }
    val exploring = term.length < 2 && genre.isEmpty()
    val cells = when {
        exploring -> discovery.map(::cell)
        resolved != request -> emptyList()
        else -> found.shows.map { show ->
            Cell("s${show.key}", show.title, "Series", Api.image(show.poster)) { select("s${show.key}") { onShow(show.key) } }
        } + found.items.map(::cell)
    }
    val resultsState = rememberLazyListState()
    val resultFocus = remember { FocusRequester() }
    val firstKey = remember { FocusRequester() }
    LaunchedEffect(Unit) { if (previousResult == null) runCatching { firstKey.requestFocus() } }
    val restoreIndex = cells.indexOfFirst { it.key == previousResult }
    LaunchedEffect(previousResult, restoreIndex) {
        if (restoreIndex >= 0) {
            val row = restoreIndex / 3 + 1
            if (resultsState.layoutInfo.visibleItemsInfo.none { it.index == row }) resultsState.scrollToItem(row)
            withFrameNanos { }
            runCatching { resultFocus.requestFocus() }
            previousResult = null
        }
    }
    val colours = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(7.dp)
    Row(Modifier.fillMaxSize().padding(start = 48.dp, end = 48.dp, top = 24.dp, bottom = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(38.dp)) {
        Column(Modifier.width(310.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Column(Modifier.fillMaxWidth().clip(shape).background(colours.surfaceVariant)) {
                TvTextField(query, ::change, Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
                    textStyle = TextStyle(color = colours.onSurface, fontSize = 17.sp),
                    cursorBrush = SolidColor(colours.onSurface),
                    decorationBox = { inner -> if (query.isEmpty()) Text("Search this library", fontSize = 17.sp, color = TvMuted); inner() })
                Box(Modifier.fillMaxWidth().height(2.dp).background(colours.primary))
            }
            Spacer(Modifier.height(4.dp))
            "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890".chunked(6).forEach { letters ->
                Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                    letters.forEach { letter ->
                        SearchKey(letter.toString(), Modifier.weight(1f).then(if (letter == 'A') Modifier.focusRequester(firstKey) else Modifier)) { change(query + letter) }
                    }
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                SearchKey("Space", Modifier.weight(1f)) { change(query + " ") }
                SearchKey("Delete", Modifier.weight(1f)) { change(query.dropLast(1)) }
                SearchKey("Clear", Modifier.weight(1f)) { change("") }
            }
            if (recent.isNotEmpty()) {
                Spacer(Modifier.height(12.dp))
                Text("Recent searches", fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    recent.forEach { search -> Pill(search.take(11)) { change(search) } }
                }
            }
        }
        LazyColumn(Modifier.weight(1f).fillMaxHeight(), state = resultsState, contentPadding = PaddingValues(bottom = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            item {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(if (exploring) "Explore your library" else genre.ifBlank { "Search results" },
                            fontSize = 18.sp, fontWeight = FontWeight.Bold)
                        Api.selectedServer()?.let { Text(it.label.friendlyServer(), color = TvMuted, fontSize = TvDesign.caption,
                            maxLines = 1, overflow = TextOverflow.Ellipsis) }
                    }
                    if (onSearchLibraries != null && genre.isEmpty()) {
                        Pill("Search libraries") { onSearchLibraries(term) }
                    }
                }
            }
            if (cells.isEmpty()) item {
                Text(when {
                    exploring -> "Type at least two letters to search."
                    resolved != request -> "Searching…"
                    error.isNotBlank() -> error
                    else -> "Nothing found."
                }, color = TvMuted, fontSize = 14.sp)
            }
            items(cells.chunked(3)) { cards ->
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    cards.forEach { result ->
                        key(result.key) {
                            val focus = if (result.key == previousResult) Modifier.focusRequester(resultFocus) else Modifier
                            Card(result.onClick, Modifier.weight(1f).then(focus)) {
                                Box(Modifier.fillMaxWidth().aspectRatio(1.8f).clip(shape).background(colours.surfaceVariant),
                                    contentAlignment = Alignment.Center) {
                                    Text(result.label, Modifier.padding(8.dp), fontSize = 12.sp, maxLines = 2,
                                        overflow = TextOverflow.Ellipsis)
                                    result.image?.let { AsyncImage(it, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop) }
                                }
                                Text(result.label, Modifier.padding(top = 5.dp), fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                result.sub?.let { Text(it, color = TvMuted, fontSize = 12.sp) }
                            }
                        }
                    }
                    repeat(3 - cards.size) { Spacer(Modifier.weight(1f)) }
                }
            }
            if ((exploring || genre.isNotEmpty()) && genres.isNotEmpty()) {
                item { Text("Browse by genre", fontSize = 18.sp, fontWeight = FontWeight.Bold) }
                items(genres.chunked(3)) { options ->
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        options.forEach { option ->
                            Pill(option, genre == option, Modifier.weight(1f)) { change(""); genre = option }
                        }
                        repeat(3 - options.size) { Spacer(Modifier.weight(1f)) }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun SearchKey(label: String, modifier: Modifier, onClick: () -> Unit) {
    val colours = MaterialTheme.colorScheme
    Button(onClick, modifier.height(35.dp), contentPadding = PaddingValues(0.dp),
        colors = ButtonDefaults.colors(containerColor = colours.surfaceVariant, contentColor = colours.onSurface,
            focusedContainerColor = colours.onSurface, focusedContentColor = colours.surface)) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text(label, fontSize = 13.sp, maxLines = 1)
        }
    }
}
