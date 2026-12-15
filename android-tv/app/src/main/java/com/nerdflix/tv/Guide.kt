package com.nerdflix.tv

import androidx.compose.foundation.background
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import coil.compose.AsyncImage
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.MediaItem
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import androidx.tv.material3.MaterialTheme
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupProperties
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val DIM = Color(0xFFAAAAAA)

internal class Prog(val title: String, val start: Long, val end: Long, val text: String, val art: String? = null)
internal class Row(val key: String, val label: String, val name: String, val progs: List<Prog>, val tune: () -> Unit) {
    var group: String? = null
    var logo: String? = null
    /** Favourites use the web app's keys (l<id> live, t<id> library) so both clients share one list. */
    val chId get() = key.substring(1).toIntOrNull()
    val fav get() = (if (key.startsWith("v")) "l" else "t") + key.substring(1)
    val choice get() = LiveChoice(key.substring(1).toInt().let { if (key.startsWith("v")) it else -it }, group)
}

internal fun clock(ms: Long) = java.text.SimpleDateFormat("HH:mm", java.util.Locale.getDefault()).format(java.util.Date(ms))
private fun guideHalfHour(time: Long): Long {
    val local = java.util.Calendar.getInstance().apply { timeInMillis = time }
    return time - (local.get(java.util.Calendar.MINUTE) % 30) * 60_000L -
        local.get(java.util.Calendar.SECOND) * 1_000L - local.get(java.util.Calendar.MILLISECOND)
}

private val guidePrimaryTabs = listOf("All", "Favourites", "Recent", "Recordings")
private val guideTabs = listOf("Recent", "All", "Favourites", "My channels", "Live TV")
private data class GuideData(
    val live: LiveGuide, val library: List<LibChannel>, val offline: Boolean, val at: Long,
    val otherRecent: List<LiveChannel>, val recent: List<Int>,
)

/**
 * Same shape as the web guide: time chips (Now, +3 h ... Tomorrow), a preview strip on top (programme under focus), a row per channel with what is on and next; OK tunes in.
 * Menu toggles a favourite (kept per profile on the server); favourites list first. Live channels use negative item ids (see PlayerScreen).
 */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun TvTab(favs: List<String>, favsReady: Boolean, onFav: (String) -> Unit, onPlay: (Item) -> Unit) {
    val owner = remember { Api.mediaOwner("guide", "") }
    var shift by rememberSaveable { mutableIntStateOf(0) }
    var q by rememberSaveable { mutableStateOf("") }
    var kind by rememberSaveable { mutableStateOf("All") }
    var language by rememberSaveable { mutableStateOf("") }
    var country by rememberSaveable { mutableStateOf("") }
    var countries by remember { mutableStateOf(emptyList<String>()) }
    var groups by remember { mutableStateOf(emptyList<String>()) } // channel groups for the rail, reported by the guide once loaded
    var pick by remember { mutableStateOf("") } // which PickerDialog is open
    var revision by rememberSaveable { mutableIntStateOf(0) }
    val timeFocus = remember { FocusRequester() }
    val tabFocus = remember { guidePrimaryTabs.associateWith { FocusRequester() } }
    var restoreTab by remember { mutableStateOf<String?>(null) }
    val at = if (shift == 0) null else guideHalfHour(System.currentTimeMillis() + shift * 3_600_000L)
    val times = listOf(0 to "Now", 3 to "+3 h", 6 to "+6 h", 12 to "+12 h", 24 to "Tomorrow")
    fun leaveRecordings() { if (kind == "Recordings") kind = "All" }
    fun resetFilters() {
        kind = "All"
        shift = 0
        q = ""
        language = ""
        country = ""
    }
    val filtersActive = kind !in guidePrimaryTabs || shift != 0 || q.isNotBlank() || country.isNotEmpty() || language.isNotEmpty()
    val toolbar: @Composable () -> Unit = {
        LaunchedEffect(restoreTab) {
            restoreTab?.let { tab ->
                withFrameNanos { }
                runCatching { tabFocus.getValue(tab).requestFocus() }
                restoreTab = null
            }
        }
        Row(Modifier.fillMaxWidth().padding(horizontal = 48.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            guidePrimaryTabs.forEach { tab ->
                val active = tab == kind
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Button(onClick = { if (kind != tab) { kind = tab; restoreTab = tab } }, modifier = Modifier.focusRequester(tabFocus.getValue(tab)), contentPadding = PaddingValues(horizontal = 8.dp)) {
                        Text(if (tab == "All") "All channels" else tab, fontSize = 13.sp, maxLines = 1)
                    }
                    Box(Modifier.width(44.dp).height(2.dp).background(if (active) MaterialTheme.colorScheme.primary else Color.Transparent))
                }
            }
            Spacer(Modifier.weight(1f))
            Pill(times.first { it.first == shift }.second, shift != 0) { pick = "time" }
            Pill(if (filtersActive) "Filters •" else "Filters", filtersActive, Modifier.focusRequester(timeFocus)) { pick = "filters" }
        }
    }
    if (kind == "Recordings") {
        Column(Modifier.fillMaxSize()) {
            toolbar()
            RecordingsList(owner)
        }
    } else GuideBody(owner, shift, at, q.trim().lowercase(), kind,
        favs, favsReady, language, country, revision,
        { countries = it.countries.ifEmpty { countries } }, { groups = it },
        toolbar = toolbar, onReload = { timeFocus.requestFocus(); revision++ },
        onBrowseAll = { timeFocus.requestFocus(); resetFilters() }, onFav = onFav, onPlay = onPlay)
    when (pick) {
        "filters" -> Popup(alignment = Alignment.Center, onDismissRequest = { pick = "" }, properties = PopupProperties(focusable = true)) {
            val close = remember { FocusRequester() }
            LaunchedEffect(Unit) { withFrameNanos { }; close.requestFocus() }
            Column(Modifier.width(520.dp).heightIn(max = 430.dp).background(MaterialTheme.colorScheme.surface, RoundedCornerShape(10.dp))
                .verticalScroll(rememberScrollState()).padding(24.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Guide filters", fontSize = 22.sp)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Pill("Close", modifier = Modifier.focusRequester(close)) { pick = "" }
                    Pill("Clear all") { resetFilters(); pick = "" }
                }
                TvTextField(q, { q = it; leaveRecordings() }, Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant).padding(10.dp),
                    textStyle = TextStyle(color = MaterialTheme.colorScheme.onSurface, fontSize = 16.sp),
                    decorationBox = { inner -> if (q.isEmpty()) Text("Search channels and programmes", color = TvMuted); inner() })
                if (countries.isNotEmpty()) Pill(country.ifEmpty { "All countries" }, country.isNotEmpty()) { pick = "country" }
                Pill("My languages", language == "mine") { language = if (language.isEmpty()) "mine" else ""; leaveRecordings() }
                (listOf("My channels", "Live TV") + groups).distinct().forEach { category ->
                    Pill(category, kind == category) { kind = category; pick = "" }
                }
            }
        }
        "time" -> PickerDialog("Time", times.map { it.first.toString() to it.second }, shift.toString(), { pick = "" }) { shift = it.toInt(); pick = ""; leaveRecordings() }
        "country" -> PickerDialog("Country", listOf("" to "All countries") + countries.map { it to it }, country, { pick = "" }) { country = it; pick = ""; leaveRecordings() }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun GuideBody(
    owner: Api.PlaybackOwner,
    shift: Int,
    at: Long?,
    q: String,
    kind: String,
    favs: List<String>,
    favsReady: Boolean,
    language: String,
    country: String,
    revision: Int,
    updateFacets: (LiveGuide) -> Unit,
    onGroups: (List<String>) -> Unit,
    toolbar: @Composable () -> Unit,
    onReload: () -> Unit,
    onBrowseAll: () -> Unit,
    onFav: (String) -> Unit,
    onPlay: (Item) -> Unit,
) {
    val ctx = LocalContext.current
    val group = kind.takeUnless { it in guideTabs }.orEmpty()
    val recentOnly = kind == "Recent"
    var returnRow by rememberSaveable(shift, q, kind) { mutableStateOf<String?>(null) }
    var returnProgramme by rememberSaveable(shift, q, kind) { mutableIntStateOf(0) }
    val request = listOf(owner, shift, language, country, revision, group, recentOnly)
    var guideData by remember(request) { mutableStateOf<GuideData?>(null) }
    var error by remember(request) { mutableStateOf("") }
    var retry by remember(request) { mutableIntStateOf(0) }
    LaunchedEffect(request, retry) {
        try {
            val guideTime = at ?: System.currentTimeMillis()
            var offline = false
            val live = try {
                Api.liveLineup(guideTime, owner = owner, language = language, country = country, group = group).also(updateFacets)
            } catch (error: CancellationException) { throw error }
            catch (error: java.io.IOException) {
                if (!offlineLiveFailure(error)) throw error
                val previous = Api.offlineLineup(owner, language = language, country = country) ?: throw error
                offline = true
                previous.also(updateFacets)
            }
            val library = try {
                if (offline) emptyList() else Api.libraryGuide(at, owner)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                emptyList()
            }
            val recent = if (recentOnly) LiveHistory.candidates(live.recent, LiveHistory.ids(ctx, owner)) else emptyList()
            val missing = recent - live.channels.map { it.id }.toSet()
            val otherRecent = if (!offline && missing.isNotEmpty()) {
                try {
                    Api.liveLineup(guideTime, owner = owner, language = language, country = country, ids = missing).channels
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { emptyList() }
            } else emptyList()
            guideData = GuideData(live, library, offline, guideTime, otherRecent, recent)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Api.Unauthorized) {
            Api.onSignedOut?.invoke()
        } catch (e: Exception) {
            error = loadFailureMessage(e)
        }
    }
    val data = guideData
    if (data == null || !favsReady) {
        Column(Modifier.fillMaxSize()) {
            toolbar()
            when {
                error.isNotEmpty() -> Problem(error) { error = ""; retry++ }
                else -> Skeleton()
            }
        }
        return
    }
    val (live, lib, offline, guideTime, otherRecent, recent) = data
    val scope = rememberCoroutineScope()
    var pages by remember(live) { mutableStateOf(LivePages().append(live)) }
    var loadingMore by remember(live) { mutableStateOf(false) }
    var note by remember { mutableStateOf("") }
    val next = pages.nextOffset?.takeUnless { offline || recentOnly }
    fun loadMore() {
        if (next == null || loadingMore) return
        loadingMore = true
        scope.launch {
            try {
                pages = pages.append(Api.liveLineup(guideTime, owner = owner, language = language,
                    country = country, offset = next, group = group))
                note = ""
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                note = loadFailureMessage(e)
            } finally {
                loadingMore = false
            }
        }
    }
    val channels = remember(pages, otherRecent) { (pages.channels + otherRecent).distinctBy { it.id } }
    val moreLabel = if (loadingMore) "Loading…" else "More channels (${channels.size} shown)"
    val wallTime by produceState(System.currentTimeMillis(), live) {
        while (true) {
            value = System.currentTimeMillis()
            delay(15_000)
        }
    }
    val now = at ?: wallTime
    val rows = remember(lib, channels) {
        (lib.map { c ->
            val progs = c.slots.mapNotNull { s -> s.item?.let { Prog(it.label, s.start, s.end, it.overview ?: "", it.backdrop ?: it.poster) } }
            val join = c.now.item.copy(progress = Progress(pos = c.now.offset, duration = c.now.item.duration ?: 0.0, resumable = c.now.offset > 1)) // join the schedule mid-programme
            Row("l${c.id}", "${c.number}", c.name, progs.ifEmpty { listOf(Prog(c.now.item.label, c.now.start, c.now.end, c.now.item.overview ?: "", c.now.item.backdrop ?: c.now.item.poster)) }) { onPlay(owner.item(join)) }
        } + channels.map { c ->
            Row("v${c.id}", c.label.ifEmpty { "${c.number}" }, c.name, c.slots.map { Prog(it.title, it.start, it.stop, it.desc) }) { onPlay(owner.item(c.asItem())) }
                .also { it.group = c.group; it.logo = c.logo }
        }).sortedByDescending { it.fav in favs } // sorted once, so a row does not move while it has focus
    }
    val groups = remember(pages.channels, live.groups) {
        LiveSelection.categories(pages.channels.map(LiveChannel::choice), live.groups)
    }
    LaunchedEffect(groups) { onGroups(groups) }
    val favKeys = favs.toList()
    val shown = remember(rows, kind, q, favKeys, recent) {
        val matches = rows.filter { r ->
            q.isEmpty() || r.name.lowercase().contains(q) || r.label.lowercase() == q ||
                r.progs.any { it.end > now && it.title.lowercase().contains(q) }
        }.associateBy { it.choice.id }
        LiveSelection.view(matches.values.map { it.choice }, kind, favKeys, recent)
            .visible.mapNotNull(matches::get)
    }
    if (shown.isEmpty()) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            toolbar()
            Column(Modifier.padding(horizontal = 48.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (offline) {
                Text("Server offline · public streams only", color = TvMuted)
                Pill("Retry guide", onClick = onReload)
            }
            Text(
                when {
                    q.isNotBlank() -> "No channels match your search."
                    recentOnly -> "Recently watched live channels will appear here."
                    rows.isEmpty() && kind == "All" && language.isEmpty() && country.isEmpty() ->
                        "Add a live source or build a channel in the web app."
                    else -> "No channels match this view. Reset filters to see more channels."
                },
                color = TvMuted,
            )
            if (note.isNotEmpty()) Text(note, color = TvMuted)
            if (next != null) Button(onClick = ::loadMore) { Text(moreLabel) }
            if (kind != "All" || q.isNotBlank() || shift != 0 || country.isNotEmpty() || language.isNotEmpty()) {
                Pill("Reset filters", onClick = onBrowseAll)
            }
            }
        }
        return
    }
    var focusedRow by remember { mutableStateOf(returnRow) }
    val sel = shown.firstOrNull { it.key == focusedRow } ?: shown.first()
    val listState = rememberLazyListState()
    val returnFocus = remember { FocusRequester() }
    LaunchedEffect(returnRow, shown) {
        val row = returnRow ?: return@LaunchedEffect
        val index = shown.indexOfFirst { it.key == row }
        if (index >= 0) {
            withFrameNanos { }
            if (listState.layoutInfo.visibleItemsInfo.none { it.key == row }) {
                listState.scrollToItem(index + if (offline) 1 else 0)
                withFrameNanos { }
            }
            runCatching { returnFocus.requestFocus() }
        }
        returnRow = null
    }
    var focusedProgramme by remember { mutableStateOf<Prog?>(null) }
    val cur = focusedProgramme?.takeIf { it in sel.progs }
        ?: sel.progs.firstOrNull { it.start <= now && now < it.end }
    var heldOk by remember { mutableStateOf(false) }
    var gridFocused by remember { mutableStateOf(false) }
    var panel by remember { mutableStateOf<Triple<Row, Prog, Int>?>(null) } // programme sheet opened with OK
    fun record(r: Row, p: Prog) {
        val ch = r.chId
        if (!r.key.startsWith("v") || ch == null) note = "Recording works on live channels with guide data."
        else scope.launch {
            note = try {
                Api.record(owner.forMedia("live", ch.toString()), ch, p.title, p.start, p.end)
                "Scheduled: ${p.title}"
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                recordingError(e, "Couldn't schedule this recording.")
            }
        }
    }
    panel?.let { (r, p, index) ->
        ProgPanel(owner, r, p, System.currentTimeMillis(), r.fav in favs, note,
            { panel = null; returnRow = r.key; returnProgramme = index },
            { panel = null; returnRow = r.key; returnProgramme = index; r.tune() }, { record(r, p) }, { onFav(r.fav) })
    }
    Column(Modifier.fillMaxSize().onPreviewKeyEvent { e ->
        if (gridFocused && e.key == Key.DirectionCenter && e.type == KeyEventType.KeyDown && e.nativeKeyEvent.repeatCount > 0) {
            if (!heldOk) onFav(sel.fav)
            heldOk = true
            true
        } else if (e.key == Key.DirectionCenter && e.type == KeyEventType.KeyUp && heldOk) {
            heldOk = false
            true
        } else if (gridFocused && e.type == KeyEventType.KeyUp && e.key == Key.ProgramRed) {
            cur?.let { record(sel, it) } ?: run { note = "Recording works on live channels with guide data." }
            true
        } else if (gridFocused && e.type == KeyEventType.KeyUp && e.key == Key.Menu) {
            onFav(sel.fav)
            true
        } else false
    }) {
        val pv = remember { ExoPlayer.Builder(ctx).build().also { it.volume = 0f } }
        var pvOn by remember { mutableStateOf(false) }
        var pvSid by remember { mutableStateOf<String?>(null) }
        DisposableEffect(Unit) { onDispose { pv.release(); pvSid?.let { s -> Thread { runCatching { kotlinx.coroutines.runBlocking { Api.stopSession(owner, s) } } }.start() } } }
        // Live preview follows the channel you rest on (after a pause, so a quick sweep does not churn tuners); muted.
        LaunchedEffect(sel.key, cur, at, offline) {
            val ch = sel.chId
            if (!sel.key.startsWith("v") || ch == null || cur?.art != null || cur?.start?.let { it > wallTime } == true || at != null || offline) { pv.stop(); pvOn = false; pvSid?.let { s -> pvSid = null; runCatching { Api.stopSession(owner, s) } }; return@LaunchedEffect }
            delay(1500)
            runCatching {
                val p = Api.livePlayback(ch, pvSid, owner = owner.forMedia("live", ch.toString()), preview = true)
                pvSid = p.sid
                pv.setMediaItem(MediaItem.fromUri(owner.absolute(p.url))); pv.prepare(); pv.playWhenReady = true; pvOn = true
            }.onFailure { if (it is CancellationException) throw it; pvOn = false } // all tuners busy: just no preview
        }
        GuidePreview(owner, sel, cur, now, at == null, offline, note, sel.fav in favs,
            onWatch = { returnRow = sel.key; sel.tune() }, onFav = { onFav(sel.fav) },
            onMore = { cur?.let { panel = Triple(sel, it, returnProgramme) } },
            preview = {
                if (pvOn && cur?.art == null) AndroidView(
                    factory = { c -> PlayerView(c).apply { player = pv; useController = false; isFocusable = false } },
                    modifier = Modifier.size(192.dp, 108.dp),
                )
            })
        toolbar()
        val start = guideHalfHour(now)
        val end = start + GUIDE_HALF_HOUR * 3
        GuideTimes(start, now)
        LazyColumn(Modifier.fillMaxSize().onFocusChanged { gridFocused = it.hasFocus }, state = listState, contentPadding = PaddingValues(start = 48.dp, end = 48.dp, bottom = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (offline) item { Pill("Retry guide", onClick = onReload) }
            items(shown, key = { it.key }) { r ->
                val programmes = r.progs.filter { it.start < end && it.end > start && it.end > it.start }.sortedBy { it.start }
                GuideChannelRow(owner, r, programmes, start, end, now, r.fav in favs,
                    restoreIndex = if (r.key == returnRow) returnProgramme else null,
                    restoreFocus = returnFocus,
                    onFocus = { programme, index ->
                        focusedRow = r.key
                        focusedProgramme = programme
                        returnProgramme = index
                    },
                    onOpen = { programme, index ->
                        returnProgramme = index
                        if (programme == null || (at == null && programme.start <= now && now < programme.end)) {
                            returnRow = r.key
                            r.tune()
                        } else panel = Triple(r, programme, index)
                    })
            }
            if (recentOnly) item { Pill("Browse all channels", onClick = onBrowseAll) }
            if (next != null) item { Button(onClick = ::loadMore) { Text(moreLabel, fontSize = 15.sp) } }
        }
    }
}


/** Programme sheet opened with OK in the guide: what it is, when, and the actions. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun ProgPanel(owner: Api.PlaybackOwner, r: Row, p: Prog, now: Long, fav: Boolean, recordingNote: String, onDismiss: () -> Unit, onWatch: () -> Unit, onRecord: () -> Unit, onFav: () -> Unit) {
    val start = remember { FocusRequester() }
    androidx.compose.ui.window.Popup(alignment = Alignment.CenterEnd, onDismissRequest = onDismiss, properties = androidx.compose.ui.window.PopupProperties(focusable = true)) {
        LaunchedEffect(Unit) { delay(60); runCatching { start.requestFocus() } }
        Column(Modifier.padding(end = 32.dp).width(520.dp).background(Color(0xFF1E1E1E), androidx.compose.foundation.shape.RoundedCornerShape(12.dp)).padding(24.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            p.art?.let { AsyncImage(owner.image(it, "w780"), null, Modifier.fillMaxWidth().height(140.dp), contentScale = ContentScale.Crop) }
            Text(p.title, color = Color.White, fontSize = 26.sp, maxLines = 2)
            Text("${r.label} ${r.name} · ${clock(p.start)}–${clock(p.end)}" + if (p.start <= now && now < p.end) " · on now" else "", fontSize = 13.sp, color = DIM)
            if (p.text.isNotEmpty()) Text(p.text, fontSize = 16.sp, maxLines = 4, color = Color(0xFFCCCCCC))
            if (recordingNote.isNotEmpty()) Text(recordingNote, fontSize = 17.sp, color = DIM)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.padding(top = 6.dp)) {
                Button(onClick = onWatch, modifier = Modifier.focusRequester(start)) { Text("Watch live", fontSize = 15.sp) }
                Button(onClick = onFav) { Text(if (fav) "★ Favourite" else "☆ Favourite", fontSize = 15.sp) }
                if (r.key.startsWith("v")) Button(onClick = onRecord) { Text("Record", fontSize = 17.sp) }
            }
        }
    }
}

private fun recordingError(error: Exception, fallback: String): String = when {
    error.message?.startsWith("HTTP 403") == true -> "Switch to a server manager profile to manage recordings."
    else -> "$fallback ${loadFailureMessage(error)}"
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun RecordingsList(owner: Api.PlaybackOwner) {
    var recordings by remember(owner) { mutableStateOf<List<Rec>?>(null) }
    var revision by remember(owner) { mutableIntStateOf(0) }
    var loadError by remember(owner) { mutableStateOf("") }
    var selected by remember(owner) { mutableStateOf<Rec?>(null) }
    var confirm by remember(owner) { mutableStateOf(false) }
    var saving by remember(owner) { mutableStateOf(false) }
    var actionError by remember(owner) { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    val closeFocus = remember { FocusRequester() }
    val rows = remember { mutableMapOf<Int, FocusRequester>() }
    var restore by remember { mutableStateOf<Int?>(null) }
    LaunchedEffect(owner, revision) {
        try {
            recordings = Api.recordings(owner)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Api.Unauthorized) {
            Api.onSignedOut?.invoke()
        } catch (e: Exception) {
            loadError = recordingError(e, "Couldn't load recordings.")
        }
    }
    val list = recordings
    LaunchedEffect(selected, list, restore) {
        val id = restore ?: return@LaunchedEffect
        if (selected != null) return@LaunchedEffect
        withFrameNanos { }
        (rows[id] ?: list?.firstOrNull()?.let { rows[it.id] })?.let { runCatching { it.requestFocus() } }
        restore = null
    }
    if (loadError.isNotEmpty()) {
        Problem(loadError) { loadError = ""; revision++ }
    } else if (list == null) {
        Skeleton()
    } else if (list.isEmpty()) {
        Text("No recordings yet. Open a live programme in the guide and choose Record.", Modifier.padding(48.dp), color = TvMuted, fontSize = 18.sp)
    } else {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(list, key = { it.id }) { recording ->
                val focus = remember { FocusRequester() }
                DisposableEffect(recording.id) {
                    rows[recording.id] = focus
                    onDispose { rows.remove(recording.id) }
                }
                Button(onClick = { selected = recording }, modifier = Modifier.fillMaxWidth().focusRequester(focus)) {
                    Text(listOfNotNull(recording.title, recording.channel, recording.status.replaceFirstChar { it.uppercase() }).joinToString(" · "), fontSize = 18.sp, maxLines = 2)
                }
            }
        }
    }
    val recording = selected ?: return
    val cancel = when (recording.action) {
        "cancel" -> true
        "remove" -> false
        else -> recording.status in setOf("scheduled", "recording")
    }
    val action = if (cancel) "Cancel recording" else "Remove recording"
    fun dismiss() {
        if (saving) return
        if (confirm) {
            confirm = false
        } else {
            restore = recording.id
            selected = null
            actionError = ""
        }
    }
    androidx.compose.ui.window.Popup(
        alignment = Alignment.Center,
        onDismissRequest = ::dismiss,
        properties = androidx.compose.ui.window.PopupProperties(focusable = true),
    ) {
        LaunchedEffect(confirm, saving) {
            if (!saving) {
                withFrameNanos { }
                closeFocus.requestFocus()
            }
        }
        Column(
            Modifier.width(520.dp).background(Color(0xFF1E1E1E), androidx.compose.foundation.shape.RoundedCornerShape(12.dp)).padding(28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(recording.title, fontSize = 25.sp)
            Text(listOfNotNull(recording.channel, "${clock(recording.start)}–${clock(recording.stop)}", recording.status.replaceFirstChar { it.uppercase() }).joinToString(" · "), color = DIM, fontSize = 18.sp)
            recording.error?.let { Text(it, fontSize = 17.sp) }
            if (confirm) Text(if (cancel) "Cancel this recording?" else "Remove this entry from Recordings?", fontSize = 20.sp)
            if (confirm && !cancel && recording.status == "done") Text("The saved recording stays in your library.", color = DIM, fontSize = 16.sp)
            if (actionError.isNotBlank()) Text(actionError, fontSize = 17.sp)
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Pill(if (confirm) "Go back" else "Close", modifier = Modifier.focusRequester(closeFocus), onClick = ::dismiss)
                Pill(if (saving) "Saving…" else if (confirm) "Confirm" else action) {
                    if (!confirm) {
                        confirm = true
                    } else if (!saving) {
                        saving = true
                        actionError = ""
                        scope.launch {
                            try {
                                Api.deleteRecording(owner.forMedia("recording", recording.id.toString()), recording.id)
                                recordings = recordings?.filterNot { it.id == recording.id }
                                revision++
                                restore = recording.id
                                selected = null
                                confirm = false
                            } catch (e: CancellationException) {
                                throw e
                            } catch (e: Exception) {
                                actionError = recordingError(e, if (cancel) "Couldn't cancel the recording." else "Couldn't remove the recording.")
                            } finally {
                                saving = false
                            }
                        }
                    }
                }
            }
        }
    }
}
