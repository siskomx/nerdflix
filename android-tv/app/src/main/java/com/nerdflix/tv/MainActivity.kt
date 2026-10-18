package com.nerdflix.tv

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.compose.ui.graphics.RectangleShape
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Surface
import androidx.tv.material3.SurfaceDefaults
import androidx.tv.material3.darkColorScheme

class MainActivity : ComponentActivity() {
    @OptIn(ExperimentalTvMaterial3Api::class)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Api.load(this)
        if (Api.token.isNotEmpty()) lifecycleScope.launch { Api.refreshEndpoints() }
        setContent {
            MaterialTheme(colorScheme = darkColorScheme(primary = Color(0xFFD32F42))) {
                Surface(Modifier.fillMaxSize(), shape = RectangleShape, colors = SurfaceDefaults.colors(containerColor = Color(0xFF101010), contentColor = Color.White)) { Root() }
            }
        }
    }
}

@Composable
private fun Root() {
    val ctx = androidx.compose.ui.platform.LocalContext.current
    var paired by remember { mutableStateOf(Api.token.isNotEmpty()) }
    var playing by remember { mutableStateOf<Item?>(null) }
    var mini by remember { mutableStateOf(false) } // an audio track keeps playing while you browse (the player stays composed, 1 dp, out of focus)
    var browserFs by remember { mutableStateOf(false) } // the browser has a video full screen: hide the tab bar
    var webv by remember { mutableStateOf<Triple<String, String, String>?>(null) } // a video the browser found: url, referer, title
    var person by remember { mutableStateOf<Person?>(null) }
    var movie by remember { mutableStateOf<Item?>(null) }
    var show by remember { mutableStateOf<String?>(null) }
    var pod by remember { mutableStateOf<Int?>(null) }
    var read by remember { mutableStateOf<Pair<String, String>?>(null) } // kind to id: book, comic, photos
    var album by remember { mutableStateOf<Album?>(null) }
    var queue by remember { mutableStateOf(listOf<Item>()) } // playlist tracks after the one playing
    var game by remember { mutableStateOf<Int?>(null) }
    var lst by remember { mutableStateOf<Pair<String, Int>?>(null) } // playlists / collections: kind to id
    var tab by remember { mutableStateOf("Home") }
    var picking by remember { mutableStateOf(Api.token.isNotEmpty() && Api.accounts.size > 1) } // several profiles: ask who is watching first
    var yt by remember { mutableStateOf<Pair<String, String>?>(null) }
    var adding by remember { mutableStateOf(false) }
    var pinFor by remember { mutableStateOf<Account?>(null) }
    var pinWrong by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    var rev by remember { mutableIntStateOf(0) } // bumps on profile change so every tab reloads for the new profile
    val signOut: () -> Unit = { Api.signOut(ctx); paired = Api.token.isNotEmpty(); picking = false; rev++ }
    LaunchedEffect(paired) { if (paired && Api.accounts.none { it.token == Api.token }) { Api.remember(ctx); rev++ } }
    Api.onSignedOut = signOut
    Api.onChangeServer = { adding = true }
    LaunchedEffect(paired, rev) { while (paired) { runCatching { Api.handoff() }.getOrNull()?.let { mini = false; playing = it }; delay(5000) } }
    var chans by remember { mutableStateOf<List<LiveChannel>>(emptyList()) }
    // Channel up/down while watching live TV: the next/previous channel by number, wrapping around.
    var chansRadio by remember { mutableStateOf(false) }
    suspend fun loadChans(radio: Boolean) {
        if (chans.isEmpty() || chansRadio != radio) { chans = runCatching { Api.liveGuide(radio = if (radio) "only" else "no").sortedBy { it.number } }.getOrDefault(emptyList()); chansRadio = radio }
    }
    // Favourites (shared with the guide and the web app: "l<id>" = live channel) and the zap filter: CH+/CH- walk All, Favourites, or one group.
    val favs = remember { androidx.compose.runtime.mutableStateListOf<String>() }
    LaunchedEffect(paired, rev) { if (paired) runCatching { Api.favs() }.getOrNull()?.let { favs.clear(); favs.addAll(it) } }
    var zapMode by remember { mutableStateOf("All") }
    fun zapPool(cur: Item): List<LiveChannel> = zapPool(chans, zapMode, favs, -cur.id)
    fun cycleZap() { val modes = listOf("All") + (if (favs.isNotEmpty()) listOf("Favourites") else emptyList()) + chans.mapNotNull { it.group?.ifBlank { null } }.distinct(); zapMode = modes[(modes.indexOf(zapMode) + 1) % modes.size] }
    fun toggleFav(cur: Item) { val k = "l${-cur.id}"; if (k in favs) favs.remove(k) else favs.add(k); scope.launch { runCatching { Api.saveFavs(favs.toList()) } } }
    fun zap(cur: Item, d: Int) = scope.launch {
        loadChans(cur.overview == "radio")
        val pool = zapPool(cur)
        val i = pool.indexOfFirst { it.id == -cur.id }
        if (pool.size > 1 && i >= 0) { val c = pool[(i + d + pool.size) % pool.size]; playing = c.asItem() }
    }
    // Number keys: the channel numbered 241 (or labelled 2.1) among the channels in the player.
    var curLive by remember { mutableStateOf<Int?>(null) }
    var lastLive by remember { mutableStateOf<Int?>(null) } // for "0 = last channel", like a satellite box
    fun tuneNumber(cur: Item, t: String): Boolean {
        val c = tuneTarget(chans, t, lastLive) ?: return false
        if (c.id != -cur.id) playing = c.asItem()
        return true
    }
    val item = playing
    LaunchedEffect(item?.id) { val n = if (item?.type == "live") -item.id else null; if (n != null && n != curLive) { lastLive = curLive; curLive = n } }
    LaunchedEffect(item?.id) { if (item?.type == "live") loadChans(item.overview == "radio") } // neighbours for the channel strip
    // Left on for days, the "now / next" would go stale: reload the lineup every 10 minutes while a channel is playing (and retry an empty one).
    LaunchedEffect(item?.type == "live", item?.overview) {
        while (item?.type == "live") { delay(600_000); runCatching { Api.liveGuide(radio = if (item.overview == "radio") "only" else "no").sortedBy { it.number } }.getOrNull()?.takeIf { it.isNotEmpty() }?.let { chans = it } }
    }
    val goTab: (String) -> Unit = { tab = it }
    val key = show
    val alb = album
    Box(Modifier.fillMaxSize()) {
    when {
        !paired || adding -> { if (adding) BackHandler { adding = false }; PairScreen(onPaired = { paired = true; adding = false; picking = false; rev++ }) }
        webv != null -> { BackHandler { webv = null }; WebPlayer(webv!!.first, webv!!.second, webv!!.third) }
        yt != null -> { BackHandler { yt = null }; YtPlayer(yt!!.first, yt!!.second) }
        item != null && !mini -> { BackHandler { if (item.isAudioTrack) mini = true else playing = null } } // the player itself is drawn after this `when`, so Mini player does not restart it
        person != null -> { BackHandler { person = null }; FadeIn { PersonScreen(person!!, onMovie = { person = null; show = null; movie = it }, onShow = { person = null; movie = null; show = it }) } }
        movie != null -> { BackHandler { movie = null }; FadeIn { MovieScreen(movie!!, onPlay = { mini = false; playing = it }, onMovie = { movie = it }, onPerson = { person = it }) } }
        key != null -> { BackHandler { show = null }; FadeIn { ShowScreen(key, onPlay = { mini = false; playing = it }, onPerson = { person = it }) } }
        read != null -> { val r = read!!; BackHandler { read = null }
            when (r.first) { "book" -> BookScreen(r.second.toInt()); "comic" -> ComicScreen(r.second.toInt()); else -> PhotoScreen(r.second) } }
        pod != null -> { BackHandler { pod = null }; PodcastScreen(pod!!) }
        game != null -> { BackHandler { game = null }; GameScreen(game!!) }
        lst != null -> { BackHandler { lst = null }; ListScreen(lst!!.first, lst!!.second, onPlay = { it, rest -> queue = rest; mini = false; playing = it }, onMovie = { movie = it }) }
        alb != null -> { BackHandler { album = null }; FadeIn { AlbumScreen(alb, onPlay = { mini = false; playing = it }) } }
        pinFor != null -> { val a = pinFor!!; BackHandler { pinFor = null; pinWrong = false }
            PinScreen(a.name, pinWrong, onSubmit = { pin -> scope.launch { if (Api.verifyPin(a, pin)) { Api.switchTo(ctx, a); pinFor = null; pinWrong = false; picking = false; rev++ } else pinWrong = true } }, onCancel = { pinFor = null; pinWrong = false }) }
        picking -> { BackHandler { picking = false }
            ProfileScreen(onPick = { a -> if (a.token == Api.token) picking = false else scope.launch { if (Api.lockedFor(a)) pinFor = a else { Api.switchTo(ctx, a); picking = false; rev++ } } }, onAdd = { adding = true }, onSignOut = signOut) }
        else -> androidx.compose.foundation.layout.Column {
            if (!browserFs) { TopBar(tab, { tab = it }, { picking = true }, nowPlaying = item?.takeIf { mini && it.isAudioTrack }?.title, onNowPlaying = { mini = false })
            UpdateBanner() }
            androidx.compose.runtime.key(rev) { androidx.compose.animation.Crossfade(tab, animationSpec = androidx.compose.animation.core.tween(200), label = "tab") { tab -> when (tab) {
                "Movies" -> MoviesTab({ movie = it }, { mini = false; playing = it })
                "Shows" -> ShowsTab { show = it }
                "Music" -> MusicTab({ album = it }, { mini = false; playing = it }, { goTab(it) })
                "Podcasts" -> PodcastsTab { pod = it }
                "Playlists" -> ListsTab("playlists") { lst = "playlists" to it }
                "Collections" -> ListsTab("collections") { lst = "collections" to it }
                "Games" -> GamesTab { game = it }
                "Reading" -> ReadingTab({ read = "book" to it.toString() }, { read = "comic" to it.toString() }, { read = "photos" to it })
                "TV" -> TvTab { mini = false; playing = it }
                "Search" -> SearchTab({ mini = false; playing = it }, { show = it })
                "Watchlist" -> WatchlistTab { mini = false; playing = it }
                "History" -> HistoryTab { mini = false; playing = it }
                "YouTube" -> YouTubeTab { u, t -> yt = u to t }
                "Browser" -> BrowserTab({ u, r, t -> webv = Triple(u, r, t) }, { browserFs = it })
                else -> HomeScreen(onPlay = { mini = false; playing = it }, onShow = { show = it })
            } } }
        }
    }
    if (item != null) androidx.compose.runtime.key(item.id) { PlayerScreen(item, onExit = { playing = null; mini = false }, onZap = { d -> zap(item, d) }, chans = chans, onNumber = { t -> tuneNumber(item, t) }, onPick = { playing = it.asItem() }, pool = zapPool(item), favs = favs.toSet(), zapMode = zapMode, onFav = { toggleFav(item) }, onZapMode = { cycleZap() }, onNext = { playing = it }, hidden = mini, onMini = { mini = true }, queueNext = { cur -> queue.indexOfFirst { it.id == cur.id }.let { if (it >= 0) queue.getOrNull(it + 1) else null } }) }
    }
}
