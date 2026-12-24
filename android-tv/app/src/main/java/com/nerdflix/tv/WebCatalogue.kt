package com.nerdflix.tv

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.tv.material3.Text
import com.nerdflix.host.libraryQuery
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable

@Serializable internal data class WebSource(val id: Int, val name: String)
@Serializable internal data class WebCard(val id: String, val title: String, val year: Int? = null, val poster: String? = null) {
    val number get() = id.takeIf { it.startsWith("w") }?.drop(1)?.toIntOrNull()?.takeIf { it > 0 }
}
@Serializable internal data class WebMirror(val name: String, val lang: String? = null, val quality: String? = null, val duration: Double? = null)
@Serializable internal data class WebSeason(val season: Int, val episodes: List<WebCard>)
@Serializable internal data class WebDoc(
    val title: String, val overview: String? = null, val canPlay: Boolean = true,
    val seasons: List<WebSeason>? = null, val servers: List<WebMirror> = emptyList(),
)

@Composable
internal fun WebCatalogue(owner: Api.PlaybackOwner, open: (WebCard) -> Unit) = Load("web-catalogue", { Api.webSources(owner) }) { sources ->
    if (sources.isEmpty()) {
        Text("No add-ons yet. In Nerdflix on a computer or phone, open Video, then Add-ons.", Modifier.padding(32.dp))
        return@Load
    }
    var source by rememberSaveable { mutableIntStateOf(sources.first().id) }
    var category by rememberSaveable { mutableStateOf("") }
    var query by rememberSaveable { mutableStateOf("") }
    var term by rememberSaveable { mutableStateOf("") }
    var page by rememberSaveable { mutableIntStateOf(0) }
    var retry by remember { mutableIntStateOf(0) }
    var kinds by remember(source) { mutableStateOf(emptyList<String>()) }
    var rows by remember(source, category, term) { mutableStateOf(emptyList<WebCard>()) }
    var more by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(source) {
        try { kinds = Api.webKinds(owner, source) }
        catch (e: CancellationException) { throw e }
        catch (_: Exception) { kinds = emptyList() }
    }
    LaunchedEffect(source, category, term, page, retry) {
        error = null
        more = false
        try {
            val fresh = if (term.isBlank()) Api.webItems(owner, source, category, page) else Api.webSearch(owner, term)
            rows = (if (page == 0) fresh else rows + fresh).distinctBy { it.id }
            more = term.isBlank() && fresh.size == 200
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) { error = e.message ?: "Couldn't load web titles." }
    }
    Column(Modifier.fillMaxSize().padding(32.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            TvTextField(query, { query = it.take(120) }, Modifier.weight(1f), singleLine = true,
                textStyle = TextStyle(color = Color.White), decorationBox = { inner ->
                    if (query.isEmpty()) Text("Search add-ons")
                    inner()
                })
            Pill("Search") { term = libraryQuery(query).take(120); page = 0; retry++ }
        }
        if (term.isBlank()) {
            androidx.compose.foundation.lazy.LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                items(sources, key = { it.id }) { option ->
                    Pill(option.name, source == option.id) { category = ""; page = 0; source = option.id }
                }
                item { Pill("All categories", category.isEmpty()) { category = ""; page = 0 } }
                items(kinds) { option -> Pill(option, option == category) { category = option; page = 0 } }
            }
        }
        error?.let { Text(it); Pill("Retry") { retry++ } }
        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(rows, key = { it.id }) { item ->
                if (item.number != null) Pill(listOfNotNull(item.title, item.year?.toString()).joinToString(" · ")) { open(item) }
            }
            if (more) item { Pill("More") { page++ } }
        }
    }
}

@Composable
internal fun WebTitle(card: WebCard, owner: Api.PlaybackOwner, play: (Item) -> Unit) =
    Load(card.id, { Api.webDoc(owner, card.id) }) { doc ->
        fun playItem(entry: WebCard, mirror: Int, duration: Double? = null) {
            entry.number?.let { play(owner.item(Item(it, "web", entry.title, webMirror = mirror, duration = duration))) }
        }
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            item {
                Text(doc.title)
                doc.overview?.let { Text(it) }
                if (!doc.canPlay) Text("This host cannot play web video.")
                else if (doc.servers.isEmpty() && doc.seasons.isNullOrEmpty()) Text("No playable mirror is available.")
            }
            if (doc.canPlay) {
                itemsIndexed(doc.servers) { index, mirror ->
                    Pill(listOfNotNull(mirror.name, mirror.lang, mirror.quality).joinToString(" · ")) { playItem(card, index, mirror.duration) }
                }
                doc.seasons.orEmpty().forEach { season ->
                    item { Text("Season ${season.season}") }
                    items(season.episodes, key = { "${season.season}:${it.id}" }) { episode ->
                        Pill(episode.title) { playItem(episode, 0) }
                    }
                }
            }
        }
    }
