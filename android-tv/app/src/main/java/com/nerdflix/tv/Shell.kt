package com.nerdflix.tv

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupProperties
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import android.view.KeyEvent
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.ButtonDefaults
import androidx.tv.material3.CardDefaults
import androidx.tv.material3.Glow
import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.ui.draw.alpha
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import kotlinx.coroutines.launch
import coil.compose.AsyncImage

/** Top-level tabs; Video and Music open a second row of sections (a section name is what MainActivity switches on). */
val SUBS = mapOf("Video" to listOf("Movies", "Shows", "Web", "Collections"), "Music" to listOf("Music", "Podcasts", "Playlists"), "Reading" to listOf("Reading", "Games"))
val TABS = listOf("Home", "Video", "Music", "Reading", "TV", "YouTube", "Browser") // Search, Watchlist, History live at the far right (icon + profile menu)
private val RED = Color(0xFFD32F42)

/** Same sections as the web header. Focusing a tab opens it, like hovering does on the web. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun TopBar(tab: String, onTab: (String) -> Unit, onProfile: () -> Unit, nowPlaying: String? = null, onNowPlaying: () -> Unit = {}) {
    // Slim text tabs (the old pill buttons ate a fifth of the screen): selected = white + red underline, focused = red text.
    Row(Modifier.fillMaxWidth().padding(horizontal = 48.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
        Image(painterResource(R.drawable.ic_launcher), "Nerdflix", Modifier.size(24.dp))
        Spacer(Modifier.width(6.dp))
        for (t in TABS) {
            val kids = SUBS[t]
            NavTab(t, if (kids != null) tab in kids else t == tab) { onTab(kids?.let { k -> if (tab in k) tab else k[0] } ?: t) }
        }
        Spacer(Modifier.weight(1f))
        if (nowPlaying != null) {
            var nf by remember { mutableStateOf(false) }
            val pulse by rememberInfiniteTransition(label = "np").animateFloat(0.4f, 1f, infiniteRepeatable(tween(700), RepeatMode.Reverse), label = "dot")
            Row(Modifier.padding(end = 12.dp).onFocusChanged { nf = it.isFocused }.clickable { onNowPlaying() }.border(3.dp, if (nf) Color.White else Color.Transparent, RoundedCornerShape(50)).background(Color(0xFF2A2A2A), RoundedCornerShape(50)).padding(horizontal = 12.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.size(8.dp).alpha(pulse).background(RED, CircleShape))
                Text("Now playing", fontSize = 12.sp); Text(nowPlaying, fontSize = 12.sp, color = Color(0xFFBBBBBB), maxLines = 1, modifier = Modifier.widthIn(max = 220.dp))
            }
        }
        val me = Api.accounts.firstOrNull { it.token == Api.token }?.name ?: "Profile"
        var pf by remember { mutableStateOf(false) }
        var sf by remember { mutableStateOf(false) }
        var menu by remember { mutableStateOf(false) }
        Box(Modifier.onFocusChanged { sf = it.isFocused }.clickable { onTab("Search") }.border(3.dp, if (sf) Color.White else Color.Transparent, CircleShape).padding(4.dp).size(20.dp).drawBehind {
            val c = if (tab == "Search" || sf) RED else Color(0xFFBBBBBB); val w = 2.2.dp.toPx()
            drawCircle(c, size.width * 0.34f, Offset(size.width * 0.42f, size.height * 0.42f), style = Stroke(w))
            drawLine(c, Offset(size.width * 0.66f, size.height * 0.66f), Offset(size.width * 0.95f, size.height * 0.95f), w)
        })
        Spacer(Modifier.width(8.dp))
        Box {
            Box(Modifier.onFocusChanged { pf = it.isFocused }.clickable { menu = true }.border(3.dp, if (pf) Color.White else Color.Transparent, CircleShape).padding(2.dp).size(24.dp).background(RED, CircleShape), contentAlignment = Alignment.Center) { Text(me.take(1).uppercase(), fontSize = 12.sp) }
            if (menu) Popup(alignment = Alignment.TopEnd, offset = IntOffset(0, 80), onDismissRequest = { menu = false }, properties = PopupProperties(focusable = true)) {
                Column(Modifier.width(220.dp).background(Color(0xFF1E1E1E), RoundedCornerShape(8.dp)).padding(6.dp)) {
                    for ((label, act) in listOf<Pair<String, () -> Unit>>("Watchlist" to { onTab("Watchlist") }, "History" to { onTab("History") }, "Settings" to { onTab("Settings") }, "Switch profile" to onProfile)) {
                        var f by remember { mutableStateOf(false) }
                        Text(label, Modifier.fillMaxWidth().onFocusChanged { f = it.isFocused }.clickable { menu = false; act() }.border(3.dp, if (f) Color.White else Color.Transparent, RoundedCornerShape(6.dp)).background(if (f) Color(0xFF3A3A3A) else Color.Transparent, RoundedCornerShape(6.dp)).padding(12.dp), fontSize = 14.sp, color = if (f) RED else Color.White)
                    }
                }
            }
        }
    }
    SUBS.values.firstOrNull { tab in it }?.let { kids ->
        Row(Modifier.fillMaxWidth().padding(start = 84.dp), horizontalArrangement = Arrangement.spacedBy(2.dp)) { for (k in kids) NavTab(k, k == tab, 13) { onTab(k) } }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun NavTab(label: String, selected: Boolean, size: Int = 14, onSelect: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    Column(Modifier.onFocusChanged { focused = it.isFocused; if (it.isFocused) onSelect() }.clickable { onSelect() }.border(3.dp, if (focused) Color.White else Color.Transparent, RoundedCornerShape(50)).padding(horizontal = 10.dp, vertical = 3.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(label, fontSize = size.sp, color = if (focused) RED else if (selected) Color.White else Color(0xFF999999))
        Box(Modifier.padding(top = 2.dp).height(2.dp).width(18.dp).background(if (selected || focused) RED else Color.Transparent))
    }
}

/** Runs [f] when [key] changes and shows loading/error text around the result. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun <T> Load(key: Any, f: suspend () -> T, content: @Composable (T) -> Unit) {
    var value by remember(key) { mutableStateOf<T?>(null) }
    var error by remember(key) { mutableStateOf("") }
    LaunchedEffect(key) {
        try { value = f() }
        catch (e: Api.Unauthorized) { Api.onSignedOut?.invoke() }
        catch (e: Exception) { error = "Can't load this (${e.message})." }
    }
    val v = value
    if (v == null && error.isEmpty()) Skeleton()
    else if (v == null) Box(Modifier.fillMaxSize().padding(48.dp)) { Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text(error, color = Color(0xFFAAAAAA))
        Button(onClick = { Api.onChangeServer?.invoke() }) { Text("Change server address") }
    } } else content(v)
}

/** Pulsing poster-shaped placeholders shown while a list loads, so the screen has its shape before the data arrives. */
@Composable
fun Skeleton() {
    val a by rememberInfiniteTransition(label = "skeleton").animateFloat(0.10f, 0.22f, infiniteRepeatable(tween(800), RepeatMode.Reverse), label = "pulse")
    androidx.compose.foundation.lazy.grid.LazyVerticalGrid(GridCells.Adaptive(150.dp), Modifier.fillMaxSize(), userScrollEnabled = false, contentPadding = PaddingValues(horizontal = 48.dp, vertical = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        items(18) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.fillMaxWidth().aspectRatio(2f / 3f).background(Color.White.copy(alpha = a), RoundedCornerShape(8.dp)))
                Box(Modifier.fillMaxWidth(0.7f).height(10.dp).background(Color.White.copy(alpha = a), RoundedCornerShape(4.dp)))
            }
        }
    }
}

/** Fades a screen in on first composition, so opening a title or going back is not a hard cut. */
@Composable
fun FadeIn(content: @Composable () -> Unit) {
    var shown by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { shown = true }
    val a by animateFloatAsState(if (shown) 1f else 0f, androidx.compose.animation.core.tween(220), label = "fade")
    Box(Modifier.fillMaxSize().alpha(a)) { content() }
}

/** The card last opened from each list, so Back puts focus on it again (read once, then forgotten, so plain tab switches keep focus on the tab bar). */
object FocusMemory {
    private val m = mutableMapOf<String, String>()
    fun remember(list: String, key: String) { m[list] = key }
    @Composable
    fun modifier(list: String, key: String): Modifier {
        val fr = remember { FocusRequester() }
        if (m[list] == key) LaunchedEffect(Unit) { withFrameNanos { }; runCatching { fr.requestFocus() }; m.remove(list) }
        return Modifier.focusRequester(fr)
    }
}

/** Grid scroll positions kept for the app session, so backing out of a title lands where you were. */
private val gridStates = mutableMapOf<String, LazyGridState>()

class Cell(val key: String, val label: String, val sub: String? = null, val image: String?, val square: Boolean = false, val onClick: () -> Unit)

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun Grid(cells: List<Cell>, empty: String, stateKey: String? = null) {
    if (cells.isEmpty()) { Box(Modifier.fillMaxSize().padding(48.dp)) { Text(empty, color = Color(0xFFAAAAAA)) }; return }
    LazyVerticalGrid(GridCells.Adaptive(150.dp), Modifier.fillMaxSize(), state = stateKey?.let { gridStates.getOrPut(it) { LazyGridState() } } ?: androidx.compose.foundation.lazy.grid.rememberLazyGridState(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        items(cells, key = { it.key }) { c ->
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Card(onClick = { if (stateKey != null) FocusMemory.remember(stateKey, c.key); c.onClick() }, glow = CardDefaults.glow(focusedGlow = Glow(Color(0x99D32F42), 14.dp)), scale = CardDefaults.scale(focusedScale = 1.08f), modifier = (if (stateKey != null) FocusMemory.modifier(stateKey, c.key) else Modifier).fillMaxWidth().aspectRatio(if (c.square) 1f else 2f / 3f)) {
                    AsyncImage(c.image, c.label, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                }
                Text(c.label, fontSize = 13.sp, maxLines = 2, color = Color(0xFFDDDDDD))
                if (c.sub != null) Text(c.sub, fontSize = 11.sp, maxLines = 1, color = Color(0xFF888888))
            }
        }
    }
}

private fun itemCells(list: List<Item>, onPlay: (Item) -> Unit) = list.map { Cell("i${it.id}", it.label, null, Api.image(it)) { onPlay(it) } }

/** Movies as a coverflow (Play starts it, OK opens its page); the Grid pill switches to the poster wall. */
@Composable fun MoviesTab(onOpen: (Item) -> Unit, onPlay: (Item) -> Unit = onOpen) = Load("movies", { Api.movies() }) { list ->
    var grid by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize()) {
        if (grid) { Row(Modifier.padding(horizontal = 48.dp, vertical = 4.dp)) { Pill("Coverflow") { grid = false } }; Grid(itemCells(list, onOpen), "No movies yet.", "movies") }
        else if (list.isEmpty()) Text("No movies yet.", Modifier.padding(48.dp), color = Color(0xFFAAAAAA))
        else Coverflow(list.map { m -> CoverItem("m${m.id}", m.title, listOfNotNull(m.year?.toString(), m.rating?.takeIf { it > 0 }?.let { "★ %.1f".format(it) }, m.duration?.takeIf { it > 0 }?.let { "${(it / 60).toInt()} min" }).joinToString(" · "), Api.image(m), onPlay = { onPlay(m) }, onOpen = { onOpen(m) }) }, "movies", Modifier.fillMaxWidth()) { Pill("Grid") { grid = true } }
    }
}
@Composable fun WatchlistTab(onPlay: (Item) -> Unit) = Load("watchlist", { Api.items("/api/watchlist") }) { Grid(itemCells(it, onPlay), "Your watchlist is empty. Add titles from the web app.") }
@Composable fun HistoryTab(onPlay: (Item) -> Unit) = Load("history", { Api.items("/api/history") }) { Grid(itemCells(it, onPlay), "Nothing watched yet.") }
@Composable fun ShowsTab(onShow: (String) -> Unit) = Load("shows", { Api.shows() }) { list ->
    Grid(list.map { s -> Cell("s" + s.key, s.title, "${s.seasons} season${if (s.seasons == 1) "" else "s"} · ${s.episodes} ep", Api.image(s.poster)) { onShow(s.key) } }, "No shows yet.", "shows")
}
/** Music: albums, plus live radio (an M3U live source whose group starts with "Radio"). */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun MusicTab(onAlbum: (Album) -> Unit, onPlay: (Item, List<Item>) -> Unit, onTab: (String) -> Unit = {}) {
    var part by remember { mutableStateOf("Albums") }
    val scope = rememberCoroutineScope()
    Column(Modifier.fillMaxSize()) {
        if (part == "Albums") Load("music", { Api.albums() }) { list ->
            if (list.isEmpty()) Text("No music yet.", Modifier.padding(48.dp), color = Color(0xFFAAAAAA))
            else Coverflow(list.map { album ->
                CoverItem(
                    "a" + album.key,
                    album.album,
                    "${album.artist} · ${album.tracks} track${if (album.tracks == 1) "" else "s"}",
                    album.art?.let { Api.absolute(it) },
                    square = true,
                    onPlay = {
                        scope.launch {
                            val tracks = runCatching { Api.albumTracks(album.key) }.getOrNull().orEmpty()
                            tracks.firstOrNull()?.let { onPlay(it, tracks) }
                        }
                    },
                    onOpen = { onAlbum(album) },
                )
            }, "albums") {
                Pill("Albums", true) {}; Pill("Live radio") { part = "Live radio" }; Pill("Playlists") { onTab("Playlists") }
            }
        } else {
            Row(Modifier.padding(horizontal = 48.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) { Pill("Albums") { part = "Albums" }; Pill("Live radio", true) {} }
            RadioGrid { onPlay(it, emptyList()) }
        }
    }
}

@Composable
private fun RadioGrid(onPlay: (Item) -> Unit) = Load("radio", { Api.liveGuide(radio = "only").sortedBy { it.number } }) { list ->
    Grid(list.map { c -> Cell("r${c.id}", c.name, c.group, c.logo, square = true) { onPlay(c.asItem()) } }, "No radio stations. Add an M3U live source with group-title \"Radio ...\".")
}

/** One album: tracks in order; OK plays that track. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun AlbumScreen(album: Album, onPlay: (Item, List<Item>) -> Unit) {
    Load(album.key, { Api.albumTracks(album.key) }) { tracks ->
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 32.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            item { Text(album.album, fontSize = 30.sp); Text(album.artist, fontSize = 16.sp, color = Color(0xFFAAAAAA), modifier = Modifier.padding(bottom = 12.dp)) }
            items(tracks, key = { it.id }) { t ->
                Button(onClick = { onPlay(t, tracks) }, modifier = Modifier.fillMaxWidth()) { Text(t.title, fontSize = 16.sp, modifier = Modifier.fillMaxWidth()) }
            }
        }
    }
}

/** Who is watching: saved profiles on this TV, plus pairing another one or removing the current one. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun ProfileScreen(onPick: (Account) -> Unit, onAdd: () -> Unit, onSignOut: () -> Unit) {
    val firstAccount = Api.accounts.firstOrNull()
    val firstFocus = remember { FocusRequester() }
    LaunchedEffect(firstAccount) {
        if (firstAccount != null) {
            androidx.compose.runtime.withFrameNanos { }
            runCatching { firstFocus.requestFocus() }
        }
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 160.dp, vertical = 48.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        item { Text("Who's watching?", fontSize = 30.sp, modifier = Modifier.padding(bottom = 12.dp)) }
        items(Api.accounts, key = { it.token }) { a ->
            val focus = if (a == firstAccount) Modifier.focusRequester(firstFocus) else Modifier
            Button(onClick = { onPick(a) }, modifier = focus.fillMaxWidth(), colors = ButtonDefaults.colors(containerColor = if (a.token == Api.token) RED else Color(0xFF222222), contentColor = Color.White, focusedContainerColor = RED, focusedContentColor = Color.White)) {
                Text(a.name + if (a.token == Api.token) "  ·  current" else "", fontSize = 18.sp)
            }
        }
        item { Button(onClick = onAdd, modifier = Modifier.fillMaxWidth()) { Text("Add profile (pair again)", fontSize = 16.sp) } }
        item { Button(onClick = onSignOut, modifier = Modifier.fillMaxWidth()) { Text("Sign out of this profile", fontSize = 16.sp, color = Color(0xFFAAAAAA)) } }
    }
}

/** Digits with the remote; OK submits. The profile's PIN is 4 to 8 digits. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun PinScreen(name: String, wrong: Boolean, onSubmit: (String) -> Unit, onCancel: () -> Unit) {
    var pin by remember { mutableStateOf("") }
    val firstDigitFocus = remember { FocusRequester() }
    LaunchedEffect(firstDigitFocus) {
        withFrameNanos { }
        firstDigitFocus.requestFocus()
    }
    fun addDigit(digit: Char) {
        if (pin.length < 8) pin += digit
    }
    fun deleteDigit() { pin = pin.dropLast(1) }
    val remoteKeys = Modifier.onPreviewKeyEvent { event ->
        val code = event.nativeKeyEvent.keyCode
        val digit = when (code) {
            in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> '0' + (code - KeyEvent.KEYCODE_0)
            in KeyEvent.KEYCODE_NUMPAD_0..KeyEvent.KEYCODE_NUMPAD_9 -> '0' + (code - KeyEvent.KEYCODE_NUMPAD_0)
            else -> null
        }
        when {
            digit != null -> {
                if (event.type == KeyEventType.KeyDown && event.nativeKeyEvent.repeatCount == 0) addDigit(digit)
                true
            }
            code == KeyEvent.KEYCODE_DEL || code == KeyEvent.KEYCODE_FORWARD_DEL -> {
                if (event.type == KeyEventType.KeyDown) deleteDigit()
                true
            }
            else -> false
        }
    }
    Column(Modifier.fillMaxSize().then(remoteKeys).padding(48.dp), Arrangement.spacedBy(16.dp), Alignment.CenterHorizontally) {
        Text("PIN for $name", fontSize = 30.sp)
        Text("●".repeat(pin.length).ifEmpty { "Enter the PIN" }, fontSize = 28.sp, color = Color(0xFFAAAAAA))
        if (wrong) Text("Wrong PIN. Try again.", color = Color(0xFFFF8A80))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (digit in "1234567890") {
                val focus = if (digit == '1') Modifier.focusRequester(firstDigitFocus) else Modifier
                Button(onClick = { addDigit(digit) }, modifier = focus) {
                    Text("$digit", fontSize = 20.sp)
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = ::deleteDigit) { Text("Delete") }
            Button(onClick = { if (pin.length >= 4) { onSubmit(pin); pin = "" } }) { Text("OK") }
            Button(onClick = onCancel) { Text("Cancel") }
        }
    }
}
