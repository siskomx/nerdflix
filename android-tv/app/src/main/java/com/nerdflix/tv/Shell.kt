package com.nerdflix.tv

import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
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
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import android.view.KeyEvent
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.ButtonDefaults
import androidx.tv.material3.CardDefaults
import androidx.tv.material3.Glow
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.ui.draw.alpha
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Text
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import coil.compose.AsyncImage

private val TvNavShape = RoundedCornerShape(8.dp)
private val destinations = linkedMapOf(
    "Home" to "Home", "Movies" to "Movies", "Shows" to "Series", "TV" to "Live TV", "Library" to "My Library", "Browser" to "Browser",
)
private val librarySections = listOf(
    listOf("Music", "Albums", "Radio", "Music videos", "Home videos", "Podcasts", "Playlists"),
    listOf("Web", "Collections", "YouTube"),
    listOf("Reading", "Games"),
)
internal fun subTabs(tab: String) = librarySections.firstOrNull { tab in it }

@Composable
internal fun NerdflixBrand() {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Image(painterResource(R.drawable.nerdflix_mark), null, Modifier.size(29.dp, 28.dp))
        Text("Nerdflix", fontSize = 21.sp, fontWeight = FontWeight.ExtraBold, letterSpacing = (-1).sp, color = TvInk)
    }
}

/** Keep the currently selected section distinct from remote focus. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun TopBar(
    tab: String,
    shortcuts: Map<String, String>?,
    onTab: (String) -> Unit,
    onProfile: () -> Unit,
    onLibraries: () -> Unit,
    onDevice: () -> Unit,
    topSelection: FocusRequester,
    subSelection: FocusRequester,
    serverName: String?,
    hosting: Boolean,
    nowPlaying: String?,
    onNowPlaying: () -> Unit,
) {
    val submenu = subTabs(tab)
    val scheme = MaterialTheme.colorScheme
    val ink = TvInk
    val muted = TvMuted
    val ring = TvRing
    var previewTop by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().height(TvDesign.header).padding(horizontal = TvDesign.gutter)
            .onFocusChanged { if (!it.hasFocus) previewTop = false }
            .onPreviewKeyEvent { event ->
                if (event.type == KeyEventType.KeyDown) when (event.key) {
                    Key.DirectionLeft, Key.DirectionRight -> previewTop = true
                    Key.DirectionUp, Key.DirectionDown -> previewTop = false
                }
                false
            }.focusGroup(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        NerdflixBrand()
        Spacer(Modifier.weight(1f))
        val visible = shortcuts ?: destinations
        val current = when {
            tab in visible || tab in listOf("Search", "Settings", "History", "Watchlist") -> tab
            submenu != null && "Library" in visible -> "Library"
            else -> "More"
        }
        for ((route, label) in visible) {
            val selected = route == current
            var focus = if (selected) Modifier.focusRequester(topSelection) else Modifier
            if (selected && submenu != null) focus = focus.focusProperties { down = subSelection }
            NavTab(label, selected, previewTop && route in listOf("Home", "Movies", "Shows", "TV"), focus) { onTab(route) }
        }
        Spacer(Modifier.weight(1f))
        if (nowPlaying != null) {
            var focused by remember { mutableStateOf(false) }
            val pulse by rememberInfiniteTransition(label = "np").animateFloat(0.4f, 1f, infiniteRepeatable(tween(700), RepeatMode.Reverse), label = "dot")
            Row(
                Modifier.padding(end = 8.dp).onFocusChanged { focused = it.isFocused }
                    .clickable(role = Role.Button, onClick = onNowPlaying)
                    .border(3.dp, if (focused) ring else Color.Transparent, CircleShape)
                    .padding(3.dp).background(scheme.surfaceVariant, CircleShape)
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(Modifier.size(7.dp).alpha(pulse).background(scheme.primary, CircleShape))
                Text(nowPlaying, fontSize = 12.sp, color = scheme.onSurfaceVariant, maxLines = 1,
                    overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 66.dp))
            }
        }
        if (hosting) Box(Modifier.padding(end = 6.dp).size(8.dp).background(TvDesign.positive, CircleShape)
            .semantics { contentDescription = "Hosting on this TV" })
        val me = Api.accounts.firstOrNull { it.token == Api.token }?.name ?: "Profile"
        val avatarFocus = remember { FocusRequester() }
        var profileFocused by remember { mutableStateOf(false) }
        var searchFocused by remember { mutableStateOf(false) }
        var menu by remember { mutableStateOf(false) }
        val searchSelected = tab == "Search"
        val profileSelected = tab in listOf("Watchlist", "History")
        val settingsSelected = tab == "Settings"
        Box(
            (if (searchSelected) Modifier.focusRequester(topSelection) else Modifier)
                .onFocusChanged { searchFocused = it.isFocused }
                .semantics { contentDescription = "Search"; selected = searchSelected }
                .clickable(role = Role.Button) { onTab("Search") }
                .border(3.dp, if (searchFocused) ring else Color.Transparent, CircleShape)
                .padding(6.dp).size(20.dp).drawBehind {
                    val color = if (searchSelected || searchFocused) ink else muted
                    val width = 2.2.dp.toPx()
                    drawCircle(color, size.width * 0.34f, Offset(size.width * 0.42f, size.height * 0.42f), style = Stroke(width))
                    drawLine(color, Offset(size.width * 0.66f, size.height * 0.66f), Offset(size.width * 0.95f, size.height * 0.95f), width)
                },
        )
        var settingsFocused by remember { mutableStateOf(false) }
        Image(
            painterResource(R.drawable.nerdflix_settings), "Settings",
            (if (settingsSelected) Modifier.focusRequester(topSelection) else Modifier)
                .onFocusChanged { settingsFocused = it.isFocused }
                .semantics { selected = settingsSelected }
                .clickable(role = Role.Button) { onTab("Settings") }
                .border(TvDesign.ringWidth, if (settingsFocused) ring else Color.Transparent, CircleShape)
                .padding(7.dp).size(20.dp),
            colorFilter = androidx.compose.ui.graphics.ColorFilter.tint(if (settingsSelected) scheme.primary else ink),
        )
        Box {
            Box(
                Modifier.focusRequester(avatarFocus)
                    .then(if (profileSelected) Modifier.focusRequester(topSelection) else Modifier)
                    .onFocusChanged { profileFocused = it.isFocused }
                    .semantics { contentDescription = "Profile menu, $me"; selected = profileSelected }
                    .clickable(role = Role.Button) { menu = true }
                    .border(3.dp, if (profileFocused) ring else Color.Transparent, CircleShape)
                    .padding(4.dp).size(26.dp)
                    .background(if (profileSelected) scheme.inverseSurface else Color(0xFF315B60), CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Text(me.take(1).uppercase(), fontSize = 14.sp, color = if (profileSelected) scheme.inverseOnSurface else Color.White)
            }
            if (menu) {
                fun closeMenu() {
                    menu = false
                    avatarFocus.requestFocus()
                }
                val drop = with(androidx.compose.ui.platform.LocalDensity.current) { 42.dp.roundToPx() }
                Popup(alignment = Alignment.TopEnd, offset = IntOffset(0, drop), onDismissRequest = ::closeMenu,
                    properties = PopupProperties(focusable = true)) {
                    val firstItem = remember { FocusRequester() }
                    LaunchedEffect(Unit) { withFrameNanos { }; firstItem.requestFocus() }
                    val options = listOf<Pair<String, () -> Unit>>(
                        "Watchlist" to { onTab("Watchlist") },
                        "History" to { onTab("History") },
                        "Manage servers" to onLibraries,
                        "Device files & USB" to onDevice,
                        "Switch profile" to onProfile,
                    )
                    Column(
                        Modifier.width(220.dp).background(scheme.surface, RoundedCornerShape(8.dp)).padding(6.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(me, modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp), fontSize = 18.sp)
                        serverName?.let {
                            Text(it.friendlyServer(), modifier = Modifier.padding(horizontal = 12.dp, vertical = 2.dp), color = muted, fontSize = 16.sp)
                        }
                        if (hosting) Text("Hosting on this TV", modifier = Modifier.padding(horizontal = 12.dp, vertical = 2.dp), color = muted, fontSize = 16.sp)
                        options.forEachIndexed { index, (label, action) ->
                            val focus = if (index == 0) Modifier.focusRequester(firstItem) else Modifier
                            Button(
                                onClick = { closeMenu(); action() },
                                modifier = focus.fillMaxWidth(),
                                colors = ButtonDefaults.colors(
                                    containerColor = scheme.surface,
                                    contentColor = scheme.onSurface,
                                    focusedContainerColor = scheme.inverseSurface,
                                    focusedContentColor = scheme.inverseOnSurface,
                                ),
                            ) { Text(label, fontSize = 14.sp) }
                        }
                    }
                }
            }
        }
    }
    if (submenu != null) {
        var previewSub by remember(submenu) { mutableStateOf(false) }
        Row(
            Modifier.fillMaxWidth().padding(start = 84.dp)
                .onFocusChanged { if (!it.hasFocus) previewSub = false }
                .onPreviewKeyEvent { event ->
                    if (event.type == KeyEventType.KeyDown) when (event.key) {
                        Key.DirectionLeft, Key.DirectionRight -> previewSub = true
                        Key.DirectionUp, Key.DirectionDown -> previewSub = false
                    }
                    false
                }.focusGroup(),
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            for (section in submenu) {
                val selected = section == tab
                val focus = (if (selected) Modifier.focusRequester(subSelection) else Modifier)
                    .focusProperties { up = topSelection }
                NavTab(section, selected, previewSub, focus, size = 13) { onTab(section) }
            }
        }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun NavTab(label: String, active: Boolean, preview: Boolean, modifier: Modifier, size: Int = 14, onSelect: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    val pick by rememberUpdatedState(onSelect)
    LaunchedEffect(focused, preview, active) {
        if (focused && preview && !active) {
            delay(TvDesign.focusDelay)
            pick()
        }
    }
    val scheme = MaterialTheme.colorScheme
    Box(
        modifier.onFocusChanged { focused = it.isFocused }.semantics { selected = active }
            .clickable(role = Role.Tab, onClick = onSelect)
            .border(TvDesign.ringWidth, if (focused) TvRing else Color.Transparent, TvNavShape)
            .padding(horizontal = 11.dp, vertical = 7.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, fontSize = size.sp, fontWeight = if (active) FontWeight.Bold else FontWeight.Medium,
            maxLines = 1, color = if (active || focused) TvInk else TvMuted)
        if (active) Box(Modifier.align(Alignment.BottomCenter).offset(y = 5.dp)
            .size(18.dp, 2.dp).background(scheme.primary, CircleShape))
    }
}

/** Runs [f] when [key] changes and shows loading/error text around the result. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun <T> Load(key: Any, f: suspend () -> T, content: @Composable (T) -> Unit) {
    val profile = remember(key) { Api.token }
    var value by remember(key) { mutableStateOf(ScreenCache.get<T>(key)) }
    var error by remember(key) { mutableStateOf("") }
    var retry by remember(key) { mutableIntStateOf(0) }
    LaunchedEffect(key, retry) {
        try { value = f().also { ScreenCache.put(key, it, profile) } }
        catch (e: CancellationException) { throw e }
        catch (e: Api.Unauthorized) { Api.onSignedOut?.invoke() }
        catch (e: Exception) { error = loadFailureMessage(e) }
    }
    val v = value
    if (v == null && error.isEmpty()) Skeleton()
    else if (v == null) Problem(error) { error = ""; retry++ }
    else content(v)
}

internal fun loadFailureMessage(error: Throwable): String = when (error) {
    is java.net.SocketTimeoutException -> "The server is taking too long to respond."
    is java.io.IOException -> if (error.message?.startsWith("HTTP ") == true) "The server couldn't load this page."
        else "Couldn't reach the server. Check that the TV and server are connected."
    else -> "The server couldn't load this page."
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun Problem(
    message: String,
    onLibraries: (() -> Unit)? = null,
    onDevice: (() -> Unit)? = null,
    onRetry: () -> Unit,
) {
    val retryFocus = remember { FocusRequester() }
    LaunchedEffect(Unit) { withFrameNanos { }; retryFocus.requestFocus() }
    Column(
        Modifier.fillMaxSize().padding(32.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(message, fontSize = 18.sp, color = TvInk)
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Button(onClick = onRetry, modifier = Modifier.focusRequester(retryFocus)) { Text("Retry") }
            onLibraries?.let { action -> Button(onClick = action) { Text("Choose libraries") } }
            Api.onChangeServer?.let { action -> Button(onClick = action) { Text("Change server address") } }
            onDevice?.let { action -> Button(onClick = action) { Text("On this device") } }
        }
    }
}

/** Pulsing poster-shaped placeholders shown while a list loads, so the screen has its shape before the data arrives. */
@Composable
fun Skeleton() {
    val a by rememberInfiniteTransition(label = "skeleton").animateFloat(0.10f, 0.22f, infiniteRepeatable(tween(800), RepeatMode.Reverse), label = "pulse")
    val placeholder = TvInk.copy(alpha = a)
    androidx.compose.foundation.lazy.grid.LazyVerticalGrid(GridCells.Adaptive(150.dp), Modifier.fillMaxSize(), userScrollEnabled = false, contentPadding = PaddingValues(horizontal = 48.dp, vertical = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        items(18) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.fillMaxWidth().aspectRatio(2f / 3f).background(placeholder, RoundedCornerShape(8.dp)))
                Box(Modifier.fillMaxWidth(0.7f).height(10.dp).background(placeholder, RoundedCornerShape(4.dp)))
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
    if (cells.isEmpty()) { Box(Modifier.fillMaxSize().padding(48.dp)) { Text(empty, color = TvMuted) }; return }
    LazyVerticalGrid(GridCells.Adaptive(150.dp), Modifier.fillMaxSize(), state = stateKey?.let { gridStates.getOrPut(it) { LazyGridState() } } ?: androidx.compose.foundation.lazy.grid.rememberLazyGridState(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        items(cells, key = { it.key }) { c ->
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Card(onClick = { if (stateKey != null) FocusMemory.remember(stateKey, c.key); c.onClick() }, glow = CardDefaults.glow(focusedGlow = Glow(MaterialTheme.colorScheme.primary.copy(alpha = 0.6f), 14.dp)), scale = CardDefaults.scale(focusedScale = 1.08f), modifier = (if (stateKey != null) FocusMemory.modifier(stateKey, c.key) else Modifier).fillMaxWidth().aspectRatio(if (c.square) 1f else 2f / 3f)) {
                    AsyncImage(c.image, c.label, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                }
                Text(c.label, fontSize = 13.sp, maxLines = 2, color = TvInk)
                if (c.sub != null) Text(c.sub, fontSize = 11.sp, maxLines = 1, color = TvMuted)
            }
        }
    }
}

private fun itemCells(list: List<Item>, onPlay: (Item) -> Unit) = list.map { Cell("i${it.id}", it.label, null, Api.image(it)) { onPlay(it) } }

/** Movie posters and collections with optional Coverflow. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun MoviesTab(onOpen: (Item) -> Unit, onPlay: (Item) -> Unit = onOpen) {
    var grid by rememberSaveable { mutableStateOf(true) }
    var genre by rememberSaveable { mutableStateOf("") }
    var decade by rememberSaveable { mutableStateOf("") }
    var sort by rememberSaveable { mutableStateOf("newest") }
    var pick by remember { mutableStateOf("") }
    var facets by remember { mutableStateOf(MovieFacets()) }
    LaunchedEffect(Unit) { runCatching { Api.movieFacets() }.getOrNull()?.let { facets = it } }
    val sorts = listOf("az" to "A–Z", "newest" to "Newest", "popular" to "Popular", "quality" to "Best quality")
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = TvDesign.gutter, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text("Movies", Modifier.weight(1f), fontSize = TvDesign.title, fontWeight = androidx.compose.ui.text.font.FontWeight.Bold)
            Pill("Sort & filter") { pick = "filters" }
        }
        val firstGenre = remember { androidx.compose.ui.focus.FocusRequester() }
        if (facets.genres.isNotEmpty()) androidx.compose.foundation.lazy.LazyRow(Modifier.enterAtFirst(firstGenre),
            contentPadding = PaddingValues(horizontal = TvDesign.gutter, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            item { Pill("All", selected = genre.isEmpty(), modifier = Modifier.focusRequester(firstGenre)) { genre = "" } }
            items(facets.genres) { name -> Pill(name, selected = name == genre) { genre = name } }
        }
        if (pick == "filters") Row(Modifier.padding(horizontal = TvDesign.gutter, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            if (facets.genres.isNotEmpty()) Pill("Genre: " + genre.ifEmpty { "All" }) { pick = "genre" }
            if (facets.decades.isNotEmpty()) Pill("Decade: " + if (decade.isEmpty()) "All" else "${decade}s") { pick = "decade" }
            Pill("Sort: " + sorts.first { it.first == sort }.second) { pick = "sort" }
            Pill(if (grid) "Coverflow" else "Grid") { grid = !grid; pick = "" }
            Pill("Done") { pick = "" }
        }
        // language=mine: the profile's content languages; the TV has no override.
        val q = "&language=mine" + (if (genre.isEmpty()) "" else "&genre=" + java.net.URLEncoder.encode(genre, "UTF-8")) + (if (decade.isEmpty()) "" else "&decade=$decade") + "&sort=$sort"
        Load("movies|$q", { Api.movies(q) }) { list ->
            if (list.isEmpty()) Text(if (genre.isEmpty() && decade.isEmpty()) "No movies yet." else "No movies match. Change a filter above.", Modifier.padding(48.dp), color = TvMuted)
            else if (grid) MoviesWall(list, q, sort == "newest", genre.isEmpty() && decade.isEmpty(), onOpen, onPlay)
            else Coverflow(list.map { m -> CoverItem("m${m.id}", m.title, listOfNotNull(m.year?.toString(), m.rating?.takeIf { it > 0 }?.let { "★ %.1f".format(it) }, m.duration?.takeIf { it > 0 }?.let { "${(it / 60).toInt()} min" }).joinToString(" · "), Api.image(m), onPlay = { onPlay(m) }, onOpen = { if (m.opensDetails()) onOpen(m) else onPlay(m) }) }, "movies|$q", Modifier.fillMaxWidth(), coverHeight = 200.dp)
        }
    }
    when (pick) {
        "genre" -> PickerDialog("Genre", listOf("" to "All genres") + facets.genres.map { it to it }, genre, { pick = "" }) { genre = it; pick = "" }
        "decade" -> PickerDialog("Decade", listOf("" to "All decades") + facets.decades.map { it.toString() to "${it}s" }, decade, { pick = "" }) { decade = it; pick = "" }
        "sort" -> PickerDialog("Sort by", sorts, sort, { pick = "" }) { sort = it; pick = "" }
    }
}
@Composable fun WatchlistTab(onPlay: (Item) -> Unit) = Load("watchlist", { Api.items("/api/watchlist") }) { Grid(itemCells(it, onPlay), "Your watchlist is empty. Open a movie and choose + Watchlist.") }
@Composable fun HistoryTab(onPlay: (Item) -> Unit) = Load("history", { Api.items("/api/history") }) { Grid(itemCells(it, onPlay), "Nothing watched yet.") }
@Composable fun ShowsTab(onPlay: ((Item) -> Unit)? = null, onShow: (String) -> Unit) =
    Load("shows", { Api.shows() }) { list -> SeriesWall(list, onPlay, onShow) }
/** Music: albums. Radio, Music videos, Home videos, Podcasts and Playlists are their own sections in the sub row. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun MusicTab(onAlbum: (Album) -> Unit, onPlay: (Item, List<Item>) -> Unit, coverflow: Boolean) {
    val scope = rememberCoroutineScope()
    Column(Modifier.fillMaxSize()) {
        Load("music", { Api.albums() }) { list ->
            if (list.isEmpty()) Text("No music yet.", Modifier.padding(48.dp), color = TvMuted)
            else {
            val covers = list.map { album ->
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
            }
            if (coverflow) Coverflow(covers, "albums") else {
                Text("Music", Modifier.padding(horizontal = TvDesign.gutter, vertical = 12.dp),
                    fontWeight = FontWeight.Bold, fontSize = 30.sp)
                LazyVerticalGrid(GridCells.Fixed(4), contentPadding = PaddingValues(horizontal = TvDesign.gutter, vertical = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(TvDesign.gap), verticalArrangement = Arrangement.spacedBy(18.dp)) {
                    items(covers, key = { it.key }) { cover ->
                        HomeCard(cover.title, cover.image, "albums", cover.key, facts = cover.sub.orEmpty(),
                            square = true, width = null, onPlay = cover.onPlay, onClick = cover.onOpen)
                    }
                }
            }
            }
        }
    }
}

/** Live radio: an M3U live source whose group starts with "Radio". */
@Composable
fun RadioTab(onPlay: (Item) -> Unit) = Load("radio", { Api.liveGuide(radio = "only").sortedBy { it.number } }) { list ->
    Grid(list.map { c -> Cell("r${c.id}", c.name, c.group, c.logo, square = true) { onPlay(c.asItem(radio = true)) } }, "No radio stations. Add an M3U live source with group-title \"Radio ...\".")
}

/** Music videos and home videos (libraries with those categories): OK plays the video. */
@Composable
fun SideVideosTab(kind: String, onPlay: (Item) -> Unit) = Load("videos-$kind", { Api.sideVideos(kind) }) { list ->
    Grid(itemCells(list, onPlay), if (kind == "music") "No music videos yet. Add a library with the Music videos category in the web app." else "No home videos yet. Add a library with the Home videos category in the web app.", "videos-$kind")
}

/** One album: tracks in order; OK plays that track. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun AlbumScreen(album: Album, onPlay: (Item, List<Item>) -> Unit) {
    Load(album.key, { Api.albumTracks(album.key) }) { tracks ->
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 32.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            item { Text(album.album, fontSize = 30.sp); Text(album.artist, fontSize = 16.sp, color = TvMuted, modifier = Modifier.padding(bottom = 12.dp)) }
            items(tracks, key = { it.id }) { t ->
                Button(onClick = { onPlay(t, tracks) }, modifier = Modifier.fillMaxWidth()) { Text(t.title, fontSize = 16.sp, modifier = Modifier.fillMaxWidth()) }
            }
        }
    }
}

/** Who is watching: the profiles this TV can open, plus pairing another one ([onAdd], not needed on a shared TV) or removing the current one. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun ProfileScreen(tiles: List<ProfileTile>, onPick: (ProfileTile) -> Unit, onAdd: (() -> Unit)?, onSignOut: (() -> Unit)?, onLibraries: () -> Unit, message: String = "",
    onManage: (() -> Unit)? = null, child: Boolean = false) {
    val firstFocus = remember { FocusRequester() }
    var confirming by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        withFrameNanos { }
        firstFocus.requestFocus()
    }
    val frame = RoundedCornerShape(18.dp)
    val tile = RoundedCornerShape(14.dp)
    Column(Modifier.fillMaxSize().background(androidx.compose.ui.graphics.Brush.verticalGradient(
        listOf(Color(0xFF1B2737), Color(0xFF0B0E13)))), horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(28.dp, Alignment.CenterVertically)) {
        NerdflixBrand()
        Text("Who's watching?", fontWeight = FontWeight.Bold, fontSize = 34.sp)
        LazyRow(Modifier.fillMaxWidth(), contentPadding = PaddingValues(horizontal = TvDesign.gutter, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(22.dp, Alignment.CenterHorizontally)) {
            items(tiles.size + if (onAdd == null) 0 else 1, key = { index ->
                tiles.getOrNull(index)?.let { it.account?.token ?: "profile-${it.offered?.id}" } ?: "add"
            }) { index ->
                val who = tiles.getOrNull(index)
                val current = who?.account?.token == Api.token
                var focused by remember { mutableStateOf(false) }
                val focus = if (index == 0) Modifier.focusRequester(firstFocus) else Modifier
                Column(focus.width(136.dp).onFocusChanged { focused = it.hasFocus }
                    .semantics { selected = current }
                    .clickable { if (who == null) onAdd?.invoke() else onPick(who) },
                    horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Box(Modifier.size(136.dp).border(3.dp, if (focused) TvRing else Color.Transparent, frame)
                        .padding(7.dp), contentAlignment = Alignment.Center) {
                        if (who != null) ProfileIllustration(who.name, who.offered?.kids ?: (child && current), Modifier.fillMaxSize())
                        else Box(Modifier.fillMaxSize().background(Color(0xFF1A212B), tile).border(1.dp, TvMuted.copy(alpha = .65f), tile),
                            contentAlignment = Alignment.Center) { Text("+", fontSize = 48.sp, color = Color.White) }
                    }
                    Text(who?.name ?: "Add profile", fontSize = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                        color = if (focused) Color.White else TvMuted)
                    Text(if (current) "Current" else "", fontSize = TvDesign.caption, color = TvMuted)
                }
            }
        }
        if (message.isNotEmpty()) Text(message, color = MaterialTheme.colorScheme.error, fontSize = 18.sp)
        if (onSignOut == null) Pill("Libraries", onClick = onLibraries)
        else if (confirming) Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Pill("Cancel") { confirming = false }
            Pill("Confirm sign out", onClick = onSignOut)
        } else if (onManage == null) Pill("Sign out of this profile") { confirming = true }
        else Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Pill("⚙  Manage profiles", onClick = onManage)
            Pill("Sign out") { confirming = true }
        }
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
        Text("●".repeat(pin.length).ifEmpty { "Enter the PIN" }, fontSize = 28.sp, color = TvMuted)
        if (wrong) Text("Wrong PIN. Try again.", color = MaterialTheme.colorScheme.error)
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
