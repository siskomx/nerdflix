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
import com.nerdflix.host.LibraryAction
import com.nerdflix.host.LibraryBatchException
import com.nerdflix.host.LibraryCard
import com.nerdflix.host.LibraryItem
import com.nerdflix.host.LibraryProgress
import com.nerdflix.host.LibrarySnapshot
import com.nerdflix.host.LibraryVariant
import com.nerdflix.host.LibraryView
import com.nerdflix.host.libraryQuery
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

private fun Item.libraryCard(source: CombinedSource) = LibraryCard(source, this, LibraryItem(
    type, id.toString(), tmdbId?.takeIf { it > 0 }?.toString(),
    season?.takeIf { it >= 0 }, episode?.takeIf { it >= 0 }, watchlist,
    progress?.let { LibraryProgress(it.pos, it.duration, it.watched, it.resumable) }?.takeIf { it.valid() },
))

private fun LibraryVariant<Item>.description(): String = listOfNotNull(
    card.source.label,
    card.item.resolution,
    card.item.language,
    card.item.duration?.takeIf { it.isFinite() && it >= 1 }?.toLong()?.let { seconds ->
        "%d:%02d".format(java.util.Locale.ROOT, seconds / 60, seconds % 60)
    },
).joinToString(" · ")

private fun LibraryVariant<Item>.connection() = card.source.session.forMedia(reference.kind, reference.id)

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
    var watchlistFor by remember(sources, currentQuery, showWatchlist) { mutableStateOf<LibraryVariant<Item>?>(null) }
    val mode = if (showWatchlist) "watchlist" else if (currentQuery.isBlank()) "home" else "search"
    val mainSection = when (mode) { "watchlist" -> "saved"; "search" -> "results"; else -> "recent" }
    var batchGeneration by remember(sources, mode, currentQuery) { mutableLongStateOf(0) }
    fun snapshot(): LibrarySnapshot<Item> {
        val ordered = sources.mapNotNull { results[it.session.owner.serverId] }
        val rows = mapOf(
            "resume" to ordered.flatMap { result -> result.data?.continuing.orEmpty().map { it.libraryCard(result.source) } },
            mainSection to ordered.flatMap { result -> result.data?.recent.orEmpty().map { it.libraryCard(result.source) } },
        )
        return LibrarySnapshot(sources, rows, mode, currentQuery, batchGeneration)
    }
    var view by remember(sources, mode, currentQuery) { mutableStateOf<LibraryView<Item>?>(null) }
    var batchError by remember(sources, mode, currentQuery) { mutableStateOf(false) }
    LaunchedEffect(sources, mode, currentQuery, results.toMap()) {
        try {
            val revision = ++batchGeneration
            val next = snapshot().assemble()
            if (revision == batchGeneration) view = next
            batchError = false
        } catch (e: LibraryBatchException) {
            view = null
            batchError = true
        }
    }
    LaunchedEffect(sources, currentQuery, showWatchlist) {
        val slots = Semaphore(3)
        suspend fun loadSources(selection: List<CombinedSource>) {
            val authorized = unlocked
            combinedSources(selection, slots) { connection ->
                val viewer = libraryJson.parseToJsonElement(connection.combinedRequest("GET", "/api/me")).jsonObject
                check(viewer["profile"]?.jsonPrimitive?.contentOrNull == connection.owner.profileId)
                check(viewer["profileKids"]?.jsonPrimitive?.booleanOrNull != true)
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
        BasicTextField(search, { search = it.take(200) }, singleLine = true, textStyle = TextStyle(color = Color.White))
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Pill("Search libraries") { watchlistOnly = false; query = libraryQuery(search) }
            Pill("Watchlist", selected = showWatchlist) { watchlistOnly = !showWatchlist }
        }
        if (batchError) Text("Couldn't process these libraries.")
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
            val sections = if (showWatchlist) listOf("Watchlist" to mainSection) else listOf(
                "Continue Watching" to "resume",
                (if (currentQuery.isEmpty()) "Home" else "Search") to mainSection,
            )
            for ((heading, section) in sections) {
                val groups = view?.rows?.get(section).orEmpty()
                if (groups.isEmpty()) {
                    if (view != null && showWatchlist && results.size == sources.size && results.values.all { it.data?.pinRequired == false }) {
                        item { Text("Your watchlist is empty.") }
                    }
                    continue
                }
                item(key = "section:$heading") { Text(heading) }
                items(groups, key = { "$heading:${it.key}" }) { group ->
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (group.variants.size > 1) Text(group.variants.first().card.item.label)
                        for (choice in group.variants) key(choice.reference) {
                            val item = choice.card.item
                            val label = if (group.variants.size == 1) item.label + " · " + choice.description() else choice.description()
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Pill(label, modifier = Modifier.weight(1f)) {
                                    if (results[choice.reference.owner.serverId]?.data != null) {
                                        onPlay(item.copy(source = choice.connection()))
                                    }
                                }
                                Pill("Watchlist", modifier = Modifier.semantics {
                                    contentDescription = "Watchlist for ${item.label} on ${choice.card.source.label}"
                                }) { watchlistFor = choice }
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
        CombinedWatchlistDialog(
            choice.card.item.label, choice.card.source.label, session, onClose = { watchlistFor = null },
            authorize = { saved ->
                val action = LibraryAction(choice.reference, saved)
                val viewer = libraryJson.parseToJsonElement(session.combinedRequest("GET", "/api/me")).jsonObject
                check(viewer["profile"]?.jsonPrimitive?.contentOrNull == session.owner.profileId)
                check(viewer["profileKids"]?.jsonPrimitive?.booleanOrNull != true)
                check(viewer["locked"]?.jsonPrimitive?.booleanOrNull == false || choice.card.source.session in unlocked)
                val revision = batchGeneration
                check(snapshot().assemble(action).action == action && revision == batchGeneration)
            },
        ) { saved ->
            val id = choice.reference.owner.serverId
            val previous = results[id]
            val titles = previous?.data
            if (titles != null) {
                fun update(items: List<Item>, remove: Boolean) = items.mapNotNull {
                    if (it.id != choice.card.item.id || it.type != choice.card.item.type) it
                    else if (remove) null else it.copy(watchlist = saved)
                }
                results[id] = previous.copy(data = titles.copy(
                    recent = update(titles.recent, showWatchlist && !saved),
                    continuing = update(titles.continuing, false),
                ))
            }
        }
    }
}
