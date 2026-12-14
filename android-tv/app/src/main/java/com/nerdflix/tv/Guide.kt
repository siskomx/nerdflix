package com.nerdflix.tv

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.BasicTextField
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
import androidx.compose.ui.graphics.SolidColor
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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val DIM = Color(0xFFAAAAAA)

private class Prog(val title: String, val start: Long, val end: Long, val text: String, val art: String? = null)
private class Row(val key: String, val label: String, val name: String, val progs: List<Prog>, val tune: () -> Unit) {
    /** Favourites use the web app's keys (l<id> live, t<id> library) so both clients share one list. */
    val chId get() = key.substring(1).toIntOrNull()
    val fav get() = (if (key.startsWith("v")) "l" else "t") + key.substring(1)
}

private fun clock(ms: Long) = java.text.SimpleDateFormat("HH:mm", java.util.Locale.getDefault()).format(java.util.Date(ms))

/**
 * Same shape as the web guide: time chips (Now, +3 h ... Tomorrow), a preview strip on top (programme under focus), a row per channel with what is on and next; OK tunes in.
 * Menu toggles a favourite (kept per profile on the server); favourites list first. Live channels use negative item ids (see PlayerScreen).
 */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun TvTab(favs: List<String>, favsReady: Boolean, onFav: (String) -> Unit, onPlay: (Item) -> Unit) {
    val owner = remember { Api.mediaOwner("guide", "") }
    var shift by rememberSaveable { mutableIntStateOf(0) }
    var recs by rememberSaveable { mutableStateOf(false) }
    var q by rememberSaveable { mutableStateOf("") }
    var kind by rememberSaveable { mutableStateOf("All") }
    var language by rememberSaveable { mutableStateOf("") }
    var country by rememberSaveable { mutableStateOf("") }
    var countries by remember { mutableStateOf(emptyList<String>()) }
    var revision by rememberSaveable { mutableIntStateOf(0) }
    val at = if (shift == 0) null else (System.currentTimeMillis() + shift * 3_600_000L).let { it - it % 1_800_000L }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 48.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf(0 to "Now", 3 to "+3 h", 6 to "+6 h", 12 to "+12 h", 24 to "Tomorrow").forEach { (h, l) ->
                Button(onClick = { shift = h; recs = false }) { Text((if (shift == h && !recs) "✓ " else "") + l, fontSize = 14.sp) }
            }
            Button(onClick = { kind = when (kind) { "All" -> "Favourites"; "Favourites" -> "Recent"; "Recent" -> "Live TV"; "Live TV" -> "My channels"; else -> "All" }; recs = false }) { Text("Show: $kind", fontSize = 14.sp) }
            BasicTextField(q, { q = it; recs = false }, Modifier.width(260.dp).background(Color(0xFF222222)).padding(10.dp),
                textStyle = TextStyle(color = Color.White, fontSize = 16.sp), cursorBrush = SolidColor(Color.White), singleLine = true,
                decorationBox = { inner -> if (q.isEmpty()) Text("Search channels / shows…", color = DIM, fontSize = 16.sp); inner() })
            Button(onClick = { recs = true }) { Text((if (recs) "✓ " else "") + "Recordings", fontSize = 14.sp) }
        }
        if (!recs) Row(Modifier.padding(horizontal = 48.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Pill("My languages", language == "mine") { language = if (language.isEmpty()) "mine" else "" }
            if (countries.isNotEmpty()) Pill(if (country.isEmpty()) "All countries" else country) {
                val index = countries.indexOf(country) + 1
                country = countries.getOrNull(index).orEmpty()
            }
            Pill("Retry guide") { revision++ }
        }
        Box(Modifier.weight(1f)) {
            if (recs) RecordingsList(owner) else GuideBody(owner, shift, at, q.trim().lowercase(), kind,
                favs, favsReady, language, country, revision, { countries = it.countries.ifEmpty { countries } },
                onFav, onPlay)
        }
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
    onFav: (String) -> Unit,
    onPlay: (Item) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var returnRow by rememberSaveable(shift, q, kind) { mutableStateOf<String?>(null) }
    var returnProgramme by rememberSaveable(shift, q, kind) { mutableIntStateOf(0) }
    Load(listOf(shift, language, country, revision), {
        var offline = false
        val live = try {
            Api.liveLineup(at, owner = owner, language = language, country = country).also(updateFacets)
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
        Triple(live, library, offline)
    }) { (live, lib, offline) ->
        if (!favsReady) {
            Text("Loading…", Modifier.padding(48.dp), color = TvMuted)
            return@Load
        }
        val now = at ?: System.currentTimeMillis()
        val rows = remember {
            (lib.map { c ->
                val progs = c.slots.mapNotNull { s -> s.item?.let { Prog(it.label, s.start, s.end, it.overview ?: "", it.backdrop ?: it.poster) } }
                val join = c.now.item.copy(progress = Progress(pos = c.now.offset, duration = c.now.item.duration ?: 0.0, resumable = c.now.offset > 1)) // join the schedule mid-programme
                Row("l${c.id}", "${c.number}", c.name, progs.ifEmpty { listOf(Prog(c.now.item.label, c.now.start, c.now.end, c.now.item.overview ?: "", c.now.item.backdrop ?: c.now.item.poster)) }) { onPlay(owner.item(join)) }
            } + live.channels.map { c ->
                Row("v${c.id}", c.label.ifEmpty { "${c.number}" }, c.name, c.slots.map { Prog(it.title, it.start, it.stop, it.desc) }) { onPlay(owner.item(c.asItem())) }
            }).sortedByDescending { it.fav in favs } // sorted once, so a row does not move while it has focus
        }
        if (rows.isEmpty()) { Text("No channels yet. Add a live source or build a channel in the web app.", Modifier.padding(48.dp), color = TvMuted); return@Load }
        var sel by remember { mutableStateOf(rows.firstOrNull { it.key == returnRow } ?: rows.first()) }
        val shown = rows.filter { r ->
            (when (kind) { "Favourites" -> r.fav in favs; "Recent" -> r.key.startsWith("v") && r.chId in live.recent; "Live TV" -> r.key.startsWith("v"); "My channels" -> r.key.startsWith("l"); else -> true }) &&
                (q.isEmpty() || r.name.lowercase().contains(q) || r.label.lowercase() == q || r.progs.any { it.end > now && it.title.lowercase().contains(q) })
        }
        val listState = rememberLazyListState()
        val returnFocus = remember { FocusRequester() }
        LaunchedEffect(returnRow, shown) {
            val row = returnRow ?: return@LaunchedEffect
            val index = shown.indexOfFirst { it.key == row }
            if (index >= 0) {
                withFrameNanos { }
                if (listState.layoutInfo.visibleItemsInfo.none { it.key == row }) {
                    listState.scrollToItem(index)
                    withFrameNanos { }
                }
                runCatching { returnFocus.requestFocus() }
            }
            returnRow = null
        }
        val cur = sel.progs.firstOrNull { it.start <= now && now < it.end }
        var note by remember { mutableStateOf("") }
        var heldOk by remember { mutableStateOf(false) }
        Column(Modifier.fillMaxSize().onPreviewKeyEvent { e ->
            if (e.key == Key.DirectionCenter && e.type == KeyEventType.KeyDown && e.nativeKeyEvent.repeatCount > 0) {
                if (!heldOk) onFav(sel.fav)
                heldOk = true
                true
            } else if (e.key == Key.DirectionCenter && e.type == KeyEventType.KeyUp && heldOk) {
                heldOk = false
                true
            } else if (e.type == KeyEventType.KeyUp && e.key == Key.ProgramRed) {
                val ch = sel.chId; val p = cur
                if (!sel.key.startsWith("v") || ch == null || p == null) note = "Recording works on live channels with guide data."
                else scope.launch { note = runCatching { Api.record(owner.forMedia("live", ch.toString()), ch, p.title, p.start, p.end); "Scheduled: ${p.title}" }.getOrElse { "Could not schedule (${it.message}; needs an admin profile)" } }
                true
            } else if (e.type == KeyEventType.KeyUp && e.key == Key.Menu) {
                onFav(sel.fav)
                true
            } else false
        }) {
            val ctx = LocalContext.current
            val pv = remember { ExoPlayer.Builder(ctx).build().also { it.volume = 0f } }
            var pvOn by remember { mutableStateOf(false) }
            var pvSid by remember { mutableStateOf<String?>(null) }
            DisposableEffect(Unit) { onDispose { pv.release(); pvSid?.let { s -> Thread { runCatching { kotlinx.coroutines.runBlocking { Api.stopSession(owner, s) } } }.start() } } }
            // Live preview follows the channel you rest on (after a pause, so a quick sweep does not churn tuners); muted.
            LaunchedEffect(sel.key) {
                val ch = sel.chId
                if (!sel.key.startsWith("v") || ch == null || at != null || offline) { pv.stop(); pvOn = false; pvSid?.let { s -> pvSid = null; runCatching { Api.stopSession(owner, s) } }; return@LaunchedEffect }
                delay(1500)
                runCatching {
                    val p = Api.livePlayback(ch, pvSid, owner = owner.forMedia("live", ch.toString()), preview = true)
                    pvSid = p.sid
                    pv.setMediaItem(MediaItem.fromUri(owner.absolute(p.url))); pv.prepare(); pv.playWhenReady = true; pvOn = true
                }.onFailure { pvOn = false } // all tuners busy: just no preview
            }
            // Full-width banner like the web guide: programme art behind a dark fade, text on the left, the muted live preview on the right.
            Box(Modifier.fillMaxWidth().padding(horizontal = 48.dp, vertical = 8.dp).height(176.dp).background(Color(0xFF1A1A1A))) {
            cur?.art?.let { AsyncImage(owner.image(it, "w780"), null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop) }
            Box(Modifier.fillMaxSize().background(androidx.compose.ui.graphics.Brush.horizontalGradient(listOf(Color(0xF0101010), Color(0xBB101010), Color(0x55101010)))))
            Row(Modifier.fillMaxSize().padding(16.dp), horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(cur?.title ?: sel.name, color = Color.White, fontSize = 22.sp, maxLines = 1)
                Text("${sel.label} ${sel.name}" + (cur?.let { " · ${clock(it.start)}–${clock(it.end)} · " + (if (at == null) "on now" else "then") } ?: " · no guide data") + "  ·  Menu: " + (if (sel.fav in favs) "remove favourite" else "favourite"), fontSize = 13.sp, color = DIM, maxLines = 1)
                if (offline) Text("Server offline · public streams only", fontSize = 14.sp, color = Color(0xFFFFCC80))
                if (note.isNotEmpty()) Text(note, fontSize = 14.sp, color = Color(0xFFFFCC80))
                if (!cur?.text.isNullOrEmpty()) Text(cur!!.text, fontSize = 14.sp, maxLines = 2, color = Color(0xFFCCCCCC), modifier = Modifier.padding(top = 4.dp))
            }
            if (pvOn) AndroidView(factory = { c -> PlayerView(c).apply { player = pv; useController = false } }, modifier = Modifier.width(256.dp).height(144.dp))
            }
            }
            LazyColumn(Modifier.fillMaxSize(), state = listState, contentPadding = PaddingValues(horizontal = 48.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (shown.isEmpty()) item { Text("No channel matches.", color = TvMuted) }
                items(shown, key = { it.key }) { r ->
                    val ps = r.progs.filter { it.end > now }.take(2)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text((if (r.fav in favs) "★ " else "") + "${r.label}  ${r.name}", Modifier.width(220.dp), fontSize = 15.sp, maxLines = 1, color = TvMuted)
                        val programmes: List<Prog?> = if (ps.isEmpty()) listOf(null) else ps
                        programmes.forEachIndexed { index, programme ->
                            val restore = r.key == returnRow && index == returnProgramme.coerceAtMost(programmes.lastIndex)
                            val focus = if (restore) Modifier.focusRequester(returnFocus) else Modifier
                            Button(
                                onClick = {
                                    returnRow = r.key
                                    returnProgramme = index
                                    r.tune()
                                },
                                modifier = focus.weight(if (programme != null && index == 0) 1.4f else 1f)
                                    .onFocusChanged { if (it.isFocused) sel = r },
                            ) {
                                Text(programme?.let { "${clock(it.start)}  ${it.title}" } ?: "Watch live", fontSize = 15.sp, maxLines = 1)
                            }
                        }
                    }
                }
            }
        }
    }
}

/** Type with the on-screen keyboard; results follow after a short pause. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun SearchTab(onPlay: (Item) -> Unit, onShow: (String) -> Unit) {
    var q by remember { mutableStateOf("") }
    var found by remember { mutableStateOf(Found()) }
    var error by remember { mutableStateOf("") }
    LaunchedEffect(q) {
        if (q.trim().length < 2) { found = Found(); return@LaunchedEffect }
        delay(350)
        try { found = Api.search(q.trim()); error = "" }
        catch (e: Api.Unauthorized) { Api.onSignedOut?.invoke() }
        catch (e: Exception) { error = "Search failed (${e.message})." }
    }
    Column(Modifier.fillMaxSize()) {
        BasicTextField(q, { q = it }, Modifier.padding(horizontal = 48.dp, vertical = 8.dp).fillMaxWidth().background(Color(0xFF222222)).padding(14.dp),
            textStyle = TextStyle(color = Color.White, fontSize = 20.sp), cursorBrush = SolidColor(Color.White), singleLine = true,
            decorationBox = { inner -> if (q.isEmpty()) Text("Search movies, shows, music…", color = DIM, fontSize = 20.sp); inner() })
        if (error.isNotEmpty()) Text(error, Modifier.padding(horizontal = 48.dp), color = TvMuted)
        val cells = found.shows.map { s -> Cell("s" + s.key, s.title, "show", Api.image(s.poster)) { onShow(s.key) } } +
            found.items.map { i ->
                val image = if (i.type == "track") i.art?.let { path ->
                    if (i.source == null) Api.absolute(path) else Api.playbackOwner(i).absolute(path)
                } else Api.image(i)
                Cell("i${i.id}", i.label, null, image, square = i.type == "track") { onPlay(i) }
            }
        Grid(cells, if (q.trim().length < 2) "Type at least two letters." else "Nothing found.")
    }
}

/** Scheduled and finished recordings (admin profile); OK removes or cancels the entry. Finished videos stay in the library. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun RecordingsList(owner: Api.PlaybackOwner) {
    var rev by remember { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()
    Load(rev, { Api.recordings(owner) }) { list ->
        if (list.isEmpty()) { Text("No recordings. In the guide, press the red button on a live programme.", Modifier.padding(48.dp), color = TvMuted); return@Load }
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            items(list, key = { it.id }) { r ->
                Button(onClick = { scope.launch { runCatching { Api.deleteRecording(owner.forMedia("recording", r.id.toString()), r.id) }; rev++ } }, modifier = Modifier.fillMaxWidth()) {
                    Text("${clock(r.start)}  ${r.title}  ·  ${r.channel ?: ""}  ·  ${r.status}${r.error?.let { " ($it)" } ?: ""}   [OK = ${if (r.status == "scheduled" || r.status == "recording") "cancel" else "remove"}]", fontSize = 15.sp, maxLines = 1)
                }
            }
        }
    }
}
