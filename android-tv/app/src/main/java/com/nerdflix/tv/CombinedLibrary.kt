package com.nerdflix.tv

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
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
import com.nerdflix.host.LibraryRef
import com.nerdflix.host.LibrarySnapshot
import com.nerdflix.host.LibraryVariant
import com.nerdflix.host.LibraryView
import com.nerdflix.host.libraryQuery
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.*
import kotlinx.serialization.encodeToString

private val libraryJson = Json { ignoreUnknownKeys = true }

/** The admin profile's PIN is reported apart from the others. Null when the server does not say. */
private fun JsonObject.hasPin() = this["locked"]?.jsonPrimitive?.booleanOrNull?.let { it || this["adminPin"]?.jsonPrimitive?.booleanOrNull == true }

internal enum class CombinedAccess { Unavailable, Open, PinRequired }

internal suspend fun combinedAccess(session: SourceConnection): CombinedAccess = withContext(Dispatchers.IO) {
    withTimeoutOrNull(6500) {
        try {
            val viewer = libraryJson.parseToJsonElement(session.combinedRequest("GET", "/api/me")).jsonObject
            val locked = viewer.hasPin() ?: return@withTimeoutOrNull CombinedAccess.Unavailable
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

internal data class SourceTitles(val recent: List<Item>, val continuing: List<Item>, val pinRequired: Boolean = false,
    val canCopy: Boolean = false, val canSave: Boolean = false)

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

internal class CombinedBrowseState(primaryGrant: CombinedPinGrant?) {
    var search by mutableStateOf("")
    var query by mutableStateOf("")
    var watchlistOnly by mutableStateOf(false)
    var unlocked by mutableStateOf(setOfNotNull(primaryGrant?.session))
    var view by mutableStateOf<LibraryView<Item>?>(null)
    var batchGeneration by mutableLongStateOf(0)
    var restoreFocus: LibraryRef? = null
    val results = mutableStateMapOf<String, CombinedResult<SourceTitles>>()
    val scroll = LazyListState()
    val reload = Channel<List<CombinedSource>>(capacity = 12)

    fun changeMode(nextQuery: String, watchlist: Boolean) {
        if (query == nextQuery && watchlistOnly == watchlist) return
        query = nextQuery
        watchlistOnly = watchlist
        results.clear()
        view = null
        restoreFocus = null
    }
}

@Composable
internal fun CombinedLibrary(
    sources: List<CombinedSource>,
    state: CombinedBrowseState,
    onPlay: (Item) -> Unit,
) {
    val showWatchlist = state.watchlistOnly
    val currentQuery = if (showWatchlist) "" else state.query
    val results = state.results
    var pinFor by remember(sources, currentQuery, showWatchlist) { mutableStateOf<CombinedSource?>(null) }
    var copyFor by remember(sources, currentQuery, showWatchlist) { mutableStateOf<Pair<LibraryVariant<Item>, List<CombinedSource>>?>(null) }
    // Only between servers, and only to one that does not have the title yet. A library on this TV cannot be reached.
    fun copyTargets(choice: LibraryVariant<Item>, owned: List<LibraryVariant<Item>>): List<CombinedSource> {
        val from = choice.card.source.session.owner.serverId
        if (choice.card.item.type !in setOf("movie", "episode") || from.startsWith("local:") || results[from]?.data?.canCopy != true) return emptyList()
        val having = owned.map { it.card.source.session.owner.serverId }
        return sources.filter { target ->
            val id = target.session.owner.serverId
            !id.startsWith("local:") && id !in having && results[id]?.data?.canSave == true
        }
    }
    var watchlistFor by remember(sources, currentQuery, showWatchlist) { mutableStateOf<LibraryVariant<Item>?>(null) }
    val mode = if (showWatchlist) "watchlist" else if (currentQuery.isBlank()) "home" else "search"
    val mainSection = when (mode) { "watchlist" -> "saved"; "search" -> "results"; else -> "recent" }
    fun snapshot(): LibrarySnapshot<Item> {
        val ordered = sources.mapNotNull { results[it.session.owner.serverId] }
        val rows = mapOf(
            "resume" to ordered.flatMap { result -> result.data?.continuing.orEmpty().map { it.libraryCard(result.source) } },
            mainSection to ordered.flatMap { result -> result.data?.recent.orEmpty().map { it.libraryCard(result.source) } },
        )
        return LibrarySnapshot(sources, rows, mode, currentQuery, state.batchGeneration)
    }
    var batchError by remember(sources, mode, currentQuery) { mutableStateOf(false) }
    LaunchedEffect(sources, mode, currentQuery, results.toMap()) {
        try {
            val revision = ++state.batchGeneration
            val next = snapshot().assemble()
            if (revision == state.batchGeneration) state.view = next
            batchError = false
        } catch (e: LibraryBatchException) {
            state.view = null
            batchError = true
        }
    }
    LaunchedEffect(sources, currentQuery, showWatchlist) {
        val slots = Semaphore(3)
        val active = mutableMapOf<String, Job>()
        fun loadSource(source: CombinedSource): Job = launch {
            val authorized = state.unlocked
            combinedSources(listOf(source), slots) { connection ->
                val viewer = libraryJson.parseToJsonElement(connection.combinedRequest("GET", "/api/me")).jsonObject
                check(Api.confirmCombinedProfile(connection, viewer["profile"]?.jsonPrimitive?.contentOrNull))
                check(viewer["profileKids"]?.jsonPrimitive?.booleanOrNull == false ||
                    viewer["profileKids"] == null && combinedAccess(connection) != CombinedAccess.Unavailable)
                val locked = checkNotNull(viewer.hasPin())
                if (locked && connection !in authorized) {
                    return@combinedSources SourceTitles(emptyList(), emptyList(), pinRequired = true)
                }
                val manager = viewer["kind"]?.jsonPrimitive?.contentOrNull.let { it == "admin" || it == "manager" }
                val canCopy = manager || viewer["canCopy"]?.jsonPrimitive?.booleanOrNull == true
                if (showWatchlist) {
                    val items = libraryJson.decodeFromString<List<Item>>(connection.combinedRequest("GET", "/api/watchlist"))
                    SourceTitles(items, emptyList(), canCopy = canCopy, canSave = manager)
                } else if (currentQuery.isBlank()) {
                    val home = libraryJson.parseToJsonElement(connection.combinedRequest("GET", "/api/home")).jsonObject
                    fun items(key: String) = home[key]?.jsonArray.orEmpty().mapNotNull {
                        runCatching { libraryJson.decodeFromJsonElement<Item>(it) }.getOrNull()
                    }.take(30)
                    SourceTitles(items("recentlyAdded").ifEmpty { items("movies") }, items("continueWatching"), canCopy = canCopy, canSave = manager)
                } else {
                    val encoded = java.net.URLEncoder.encode(currentQuery, "UTF-8")
                    val find = libraryJson.decodeFromString<Found>(connection.combinedRequest("GET", "/api/search?q=$encoded"))
                    SourceTitles(find.items.take(30), emptyList(), canCopy = canCopy, canSave = manager)
                }
            }.collect { result -> results[result.source.session.owner.serverId] = result }
        }
        fun load(selection: List<CombinedSource>) {
            for (source in selection) {
                val id = source.session.owner.serverId
                active.remove(id)?.cancel()
                active[id] = loadSource(source)
            }
        }
        load(sources.filter { it.session.owner.serverId !in results })
        for (selection in state.reload) load(selection)
    }

    Column(Modifier.fillMaxSize().padding(38.dp), Arrangement.spacedBy(12.dp)) {
        Text("All libraries")
        TvTextField(state.search, { state.search = it.take(200) }, singleLine = true, textStyle = TextStyle(color = Color.White))
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Pill("Search libraries") { state.changeMode(libraryQuery(state.search), false) }
            Pill("Watchlist", selected = showWatchlist) { state.changeMode(state.query, !showWatchlist) }
            Pill("Refresh") { state.reload.trySend(sources) }
        }
        if (batchError) Text("Couldn't process these libraries.")
        LazyColumn(state = state.scroll, verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for (source in sources) {
                val serverId = source.session.owner.serverId
                val result = results[serverId]
                item(key = "header:$serverId") {
                    val status = when {
                        result == null -> " · Loading"
                        result.data == null -> " · Unavailable"
                        result.data.pinRequired -> " · PIN required"
                        else -> ""
                    }
                    Text(source.label + status)
                    if (result?.data?.pinRequired == true) {
                        Pill("Unlock " + source.label) { pinFor = source }
                    }
                    if (result != null && result.data == null) {
                        Pill("Retry " + source.label) {
                            val failure = results[serverId]
                            if (failure != null && failure.data == null && state.reload.trySend(listOf(source)).isSuccess) {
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
                val groups = state.view?.rows?.get(section).orEmpty()
                if (groups.isEmpty()) {
                    if (state.view != null && showWatchlist && results.size == sources.size && results.values.all { it.data?.pinRequired == false }) {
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
                            val focus = remember { FocusRequester() }
                            LaunchedEffect(choice.reference) {
                                if (state.restoreFocus == choice.reference && runCatching { focus.requestFocus() }.getOrDefault(false)) {
                                    state.restoreFocus = null
                                }
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Pill(label, modifier = Modifier.weight(1f).focusRequester(focus)) {
                                    val current = results[choice.reference.owner.serverId]?.data
                                    val row = if (section == "resume") current?.continuing else current?.recent
                                    row.orEmpty().firstOrNull { it.id == item.id && it.type == item.type }?.let {
                                        state.restoreFocus = choice.reference
                                        onPlay(it.copy(source = choice.connection()))
                                    }
                                }
                                Pill("Watchlist", modifier = Modifier.semantics {
                                    contentDescription = "Watchlist for ${item.label} on ${choice.card.source.label}"
                                }) { watchlistFor = choice }
                                val targets = copyTargets(choice, group.variants)
                                if (targets.isNotEmpty()) Pill("Save a copy", modifier = Modifier.semantics {
                                    contentDescription = "Save a copy of ${item.label} from ${choice.card.source.label}"
                                }) { copyFor = choice to targets }
                            }
                        }
                    }
                }
            }
        }
    }
    copyFor?.let { (choice, targets) ->
        CombinedCopyDialog(choice.card.item.label, choice.reference.id, choice.card.source, targets) { copyFor = null }
    }
    pinFor?.let { source ->
        CombinedPinDialog(source.label, source.session, onCancel = { pinFor = null }) { grant ->
            state.unlocked = state.unlocked + grant.session
            if (state.reload.trySend(listOf(source)).isSuccess) results.remove(source.session.owner.serverId)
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
                check(Api.confirmCombinedProfile(session, viewer["profile"]?.jsonPrimitive?.contentOrNull))
                check(viewer["profileKids"]?.jsonPrimitive?.booleanOrNull == false ||
                    viewer["profileKids"] == null && combinedAccess(session) != CombinedAccess.Unavailable)
                check(viewer["locked"]?.jsonPrimitive?.booleanOrNull == false || choice.card.source.session in state.unlocked)
                val revision = state.batchGeneration
                check(snapshot().assemble(action).action == action && revision == state.batchGeneration)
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
