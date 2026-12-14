package com.nerdflix.tv

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import com.nerdflix.host.CombinedResult
import com.nerdflix.host.CombinedSource
import com.nerdflix.host.SourceConnection
import com.nerdflix.host.combinedSources
import com.nerdflix.host.combinedRequest
import com.nerdflix.host.combinedMediaKey
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.*
import kotlinx.serialization.encodeToString

private val libraryJson = Json { ignoreUnknownKeys = true }

internal enum class CombinedAccess { Unavailable, Open, PinRequired }

internal suspend fun combinedAccess(session: SourceConnection): CombinedAccess = withContext(Dispatchers.IO) {
    withTimeoutOrNull(6500) {
        try {
            val viewer = libraryJson.parseToJsonElement(session.combinedRequest("GET", "/api/me")).jsonObject
            val locked = viewer["locked"]?.jsonPrimitive?.booleanOrNull ?: return@withTimeoutOrNull CombinedAccess.Unavailable
            val kids = viewer["profileKids"]?.jsonPrimitive?.booleanOrNull ?: run {
                val host = try {
                    libraryJson.parseToJsonElement(session.combinedRequest("GET", "/api/host")).jsonObject
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    null
                }
                host?.get("profileKids")?.jsonPrimitive?.booleanOrNull ?: run {
                    val profile = viewer["profile"]?.jsonPrimitive?.longOrNull ?: return@withTimeoutOrNull CombinedAccess.Unavailable
                    val records = libraryJson.parseToJsonElement(session.combinedRequest("GET", "/api/profiles")).jsonArray
                    records.firstOrNull { it.jsonObject["id"]?.jsonPrimitive?.longOrNull == profile }
                        ?.jsonObject?.get("kids")?.jsonPrimitive?.booleanOrNull
                }
            }
            when {
                kids != false -> CombinedAccess.Unavailable
                locked -> CombinedAccess.PinRequired
                else -> CombinedAccess.Open
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            CombinedAccess.Unavailable
        }
    } ?: CombinedAccess.Unavailable
}

internal class CombinedPinGrant private constructor(val session: SourceConnection) {
    companion object {
        suspend fun verify(session: SourceConnection, pin: String): CombinedPinGrant? = withContext(Dispatchers.IO) {
            if (pin.length !in 4..8 || pin.any { it !in '0'..'9' }) return@withContext null
            val accepted = try {
                val response = session.combinedRequest("POST", "/api/profile/pin/verify", libraryJson.encodeToString(mapOf("pin" to pin)))
                libraryJson.parseToJsonElement(response).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull == true
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                false
            }
            if (accepted) CombinedPinGrant(session) else null
        }
    }
}

@Composable
internal fun CombinedPinDialog(label: String, session: SourceConnection, onCancel: () -> Unit, onVerified: (CombinedPinGrant) -> Unit) {
    var wrong by remember(session) { mutableStateOf(false) }
    var checking by remember(session) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    Dialog(onDismissRequest = onCancel, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) {
            PinScreen(label, wrong, onSubmit = { pin ->
                if (!checking) {
                    checking = true
                    scope.launch {
                        val grant = CombinedPinGrant.verify(session, pin)
                        checking = false
                        wrong = grant == null
                        if (grant != null) onVerified(grant)
                    }
                }
            }, onCancel = onCancel)
        }
    }
}

private data class SourceTitles(val recent: List<Item>, val continuing: List<Item>, val pinRequired: Boolean = false)

private data class SourceChoice(val source: CombinedSource, val card: Item) {
    private val owner get() = source.session.owner
    val entryKey get() = "${owner.serverId}:${card.type}:${card.id}"

    val groupKey: String
        get() = combinedMediaKey(owner.serverId, card.type, card.id.toString(), card.tmdbId?.toLong(), card.season, card.episode)

    val description: String
        get() = listOfNotNull(
            source.label,
            card.resolution,
            card.language,
            card.duration?.takeIf { it.isFinite() && it >= 1 }?.toLong()?.let { seconds ->
                "%d:%02d".format(java.util.Locale.ROOT, seconds / 60, seconds % 60)
            },
        ).joinToString(" · ")

    fun connection() = source.session.forMedia(card.type, card.id.toString())
    fun playbackItem() = card.copy(source = connection())
}

@Composable
internal fun CombinedLibrary(
    sources: List<CombinedSource>,
    primaryGrant: CombinedPinGrant?,
    onPlay: (Item) -> Unit,
) {
    var search by remember { mutableStateOf("") }
    var query by remember { mutableStateOf("") }
    var watchlistOnly by remember { mutableStateOf(false) }
    val showWatchlist = watchlistOnly
    val currentQuery = if (showWatchlist) "" else query
    val results = remember(sources, currentQuery, showWatchlist) { mutableStateMapOf<String, CombinedResult<SourceTitles>>() }
    val retries = remember(sources, currentQuery, showWatchlist) { Channel<CombinedSource>(capacity = 12) }
    var unlocked by remember(sources) { mutableStateOf(setOfNotNull(primaryGrant?.session)) }
    var pinFor by remember(sources, currentQuery, showWatchlist) { mutableStateOf<CombinedSource?>(null) }
    var watchlistFor by remember(sources, currentQuery, showWatchlist) { mutableStateOf<SourceChoice?>(null) }
    LaunchedEffect(sources, currentQuery, showWatchlist) {
        val slots = Semaphore(3)
        suspend fun loadSources(selection: List<CombinedSource>) {
            val authorized = unlocked
            combinedSources(selection, slots) { connection ->
                val viewer = libraryJson.parseToJsonElement(connection.combinedRequest("GET", "/api/me")).jsonObject
                val locked = checkNotNull(viewer["locked"]?.jsonPrimitive?.booleanOrNull)
                if (locked && connection !in authorized) {
                    return@combinedSources SourceTitles(emptyList(), emptyList(), pinRequired = true)
                }
                if (showWatchlist) {
                    val items = libraryJson.decodeFromString<List<Item>>(connection.combinedRequest("GET", "/api/watchlist"))
                    SourceTitles(items, emptyList())
                } else if (currentQuery.isBlank()) {
                    val home = libraryJson.parseToJsonElement(connection.combinedRequest("GET", "/api/home")).jsonObject
                    fun items(key: String) = home[key]?.jsonArray.orEmpty().mapNotNull {
                        runCatching { libraryJson.decodeFromJsonElement<Item>(it) }.getOrNull()
                    }.take(30)
                    SourceTitles(items("recentlyAdded").ifEmpty { items("movies") }, items("continueWatching"))
                } else {
                    val encoded = java.net.URLEncoder.encode(currentQuery, "UTF-8")
                    val find = libraryJson.decodeFromString<Found>(connection.combinedRequest("GET", "/api/search?q=$encoded"))
                    SourceTitles(find.items.take(30), emptyList())
                }
            }.collect { result -> results[result.source.session.owner.serverId] = result }
        }
        launch { loadSources(sources) }
        for (source in retries) loadSources(listOf(source))
    }

    Column(Modifier.fillMaxSize().padding(38.dp), Arrangement.spacedBy(12.dp)) {
        Text("All libraries")
        BasicTextField(search, { search = it }, singleLine = true, textStyle = TextStyle(color = Color.White))
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Pill("Search libraries") { watchlistOnly = false; query = search.trim() }
            Pill("Watchlist", selected = showWatchlist) { watchlistOnly = !showWatchlist }
        }
        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for (source in sources) {
                val serverId = source.session.owner.serverId
                val state = results[serverId]
                item(key = "header:$serverId") {
                    val status = when {
                        state == null -> " · Loading"
                        state.data == null -> " · Unavailable"
                        state.data.pinRequired -> " · PIN required"
                        else -> ""
                    }
                    Text(source.label + status)
                    if (state?.data?.pinRequired == true) {
                        Pill("Unlock " + source.label) { pinFor = source }
                    }
                    if (state != null && state.data == null) {
                        Pill("Retry " + source.label) {
                            val failure = results[serverId]
                            if (failure != null && failure.data == null && retries.trySend(source).isSuccess) {
                                results.remove(serverId)
                            }
                        }
                    }
                }
            }
            val sections = if (showWatchlist) listOf("Watchlist" to SourceTitles::recent) else listOf(
                "Continue Watching" to SourceTitles::continuing,
                (if (currentQuery.isEmpty()) "Home" else "Search") to SourceTitles::recent,
            )
            for ((heading, selectTitles) in sections) {
                val groups = sources.flatMap { source ->
                    val titles = results[source.session.owner.serverId]?.data ?: return@flatMap emptyList()
                    selectTitles(titles).map { card -> SourceChoice(source, card) }
                }.distinctBy(SourceChoice::entryKey).groupBy(SourceChoice::groupKey)
                if (groups.isEmpty()) {
                    if (showWatchlist && results.size == sources.size && results.values.all { it.data?.pinRequired == false }) {
                        item { Text("Your watchlist is empty.") }
                    }
                    continue
                }
                item(key = "section:$heading") { Text(heading) }
                items(groups.entries.toList(), key = { "$heading:${it.key}" }) { group ->
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (group.value.size > 1) Text(group.value.first().card.label)
                        for (choice in group.value) {
                            val label = if (group.value.size == 1) {
                                choice.card.label + " · " + choice.description
                            } else {
                                choice.description
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Pill(label, modifier = Modifier.weight(1f)) { onPlay(choice.playbackItem()) }
                                if (choice.card.id > 0) {
                                    Pill("Watchlist", modifier = Modifier.semantics {
                                        contentDescription = "Watchlist for ${choice.card.label} on ${choice.source.label}"
                                    }) { watchlistFor = choice }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    pinFor?.let { source ->
        CombinedPinDialog(source.label, source.session, onCancel = { pinFor = null }) { grant ->
            unlocked = unlocked + grant.session
            if (retries.trySend(source).isSuccess) results.remove(source.session.owner.serverId)
            pinFor = null
        }
    }
    watchlistFor?.let { choice ->
        val session = remember(choice) { choice.connection() }
        CombinedWatchlistDialog(choice.card.label, choice.source.label, session, onClose = { watchlistFor = null }) { saved ->
            if (showWatchlist && !saved) {
                val id = choice.source.session.owner.serverId
                val previous = results[id]
                val titles = previous?.data
                if (titles != null) {
                    results[id] = previous.copy(data = titles.copy(recent = titles.recent.filterNot { it.id == choice.card.id }))
                }
            }
        }
    }
}
