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
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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
    var podEpisode by remember { mutableStateOf<Int?>(null) }
    var read by remember { mutableStateOf<Pair<String, String>?>(null) } // kind to id: book, comic, photos
    var album by remember { mutableStateOf<Album?>(null) }
    var queue by remember { mutableStateOf(emptyList<Item>()) }
    fun startPlayback(item: Item, sequence: List<Item> = emptyList()) {
        queue = sequence
        mini = false
        playing = item
    }
    val playSingle: (Item) -> Unit = { startPlayback(it) }
    var game by remember { mutableStateOf<Int?>(null) }
    var lst by remember { mutableStateOf<Pair<String, Int>?>(null) } // playlists / collections: kind to id
    var listItemFocus by remember(lst) { mutableStateOf<Int?>(null) }
    var listFocus by remember { mutableStateOf<Pair<String, Int>?>(null) }
    var tab by remember { mutableStateOf("Home") }
    var picking by remember { mutableStateOf(Api.token.isNotEmpty() && Api.accounts.size > 1) } // several profiles: ask who is watching first
    var yt by remember { mutableStateOf<Pair<String, String>?>(null) }
    var adding by remember { mutableStateOf(false) }
    var pinFor by remember { mutableStateOf<Account?>(null) }
    var pinWrong by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    var rev by remember { mutableIntStateOf(0) } // bumps on profile change so every tab reloads for the new profile
    var readingSection by remember(rev) { mutableStateOf("Books") }
    var returnToReading by remember(rev) { mutableStateOf(false) }
    val guideState = androidx.compose.runtime.key(rev) { rememberSaveableStateHolder() }
    LaunchedEffect(paired) { if (paired && Api.accounts.none { it.token == Api.token }) { Api.remember(ctx); rev++ } }
    LaunchedEffect(paired, rev) { while (paired) { runCatching { Api.handoff() }.getOrNull()?.let(playSingle); delay(5000) } }
    var chans by remember { mutableStateOf<List<LiveChannel>>(emptyList()) }
    // Channel up/down while watching live TV: the next/previous channel by number, wrapping around.
    var chansRadio by remember { mutableStateOf(false) }
    suspend fun loadChans(radio: Boolean) {
        if (chans.isEmpty() || chansRadio != radio) { chans = runCatching { Api.liveGuide(radio = if (radio) "only" else "no").sortedBy { it.number } }.getOrDefault(emptyList()); chansRadio = radio }
    }
    // Favourites (shared with the guide and the web app: "l<id>" = live channel) and the zap filter: CH+/CH- walk All, Favourites, or one group.
    val favs = remember { androidx.compose.runtime.mutableStateListOf<String>() }
    val favWrites = remember { Mutex() }
    var favsReady by remember(rev) { mutableStateOf(false) }
    var favVersion by remember { mutableIntStateOf(0) }
    LaunchedEffect(paired, rev, tab == "TV") {
        if (paired) favWrites.withLock {
            val version = favVersion
            runCatching { Api.favs() }.getOrNull()?.takeIf { favVersion == version }?.let {
                favs.clear()
                favs.addAll(it)
            }
            favsReady = true
        }
    }
    fun toggleFav(key: String) {
        if (!favs.remove(key)) favs.add(key)
        favVersion++
        val profileRev = rev
        val keys = favs.toList()
        scope.launch {
            favWrites.withLock {
                if (profileRev == rev) runCatching { Api.saveFavs(keys) }
            }
        }
    }
    var zapMode by remember { mutableStateOf("All") }
    fun zapPool(cur: Item): List<LiveChannel> = zapPool(chans, zapMode, favs, -cur.id)
    fun cycleZap() { val modes = listOf("All") + (if (favs.isNotEmpty()) listOf("Favourites") else emptyList()) + chans.mapNotNull { it.group?.ifBlank { null } }.distinct(); zapMode = modes[(modes.indexOf(zapMode) + 1) % modes.size] }
    fun zap(cur: Item, d: Int) = scope.launch {
        loadChans(cur.overview == "radio")
        val pool = zapPool(cur)
        val i = pool.indexOfFirst { it.id == -cur.id }
        if (playing === cur && pool.size > 1 && i >= 0) { val c = pool[(i + d + pool.size) % pool.size]; playing = c.asItem() }
    }
    // Number keys: the channel numbered 241 (or labelled 2.1) among the channels in the player.
    var curLive by remember { mutableStateOf<Int?>(null) }
    var lastLive by remember { mutableStateOf<Int?>(null) } // for "0 = last channel", like a satellite box
    fun stopPlayback() {
        playing = null
        mini = false
        queue = emptyList()
    }
    fun resetProfileView() {
        stopPlayback()
        person = null
        movie = null
        show = null
        pod = null
        podEpisode = null
        read = null
        album = null
        game = null
        lst = null
        listFocus = null
        webv = null
        yt = null
        browserFs = false
        tab = "Home"
        chans = emptyList()
        favs.clear()
        favVersion++
        zapMode = "All"
        curLive = null
        lastLive = null
        picking = false
        pinFor = null
        pinWrong = false
    }
    fun switchProfile(account: Account) {
        resetProfileView()
        Api.switchTo(ctx, account)
        rev++
    }
    val signOut: () -> Unit = {
        resetProfileView()
        Api.signOut(ctx)
        paired = Api.token.isNotEmpty()
        rev++
    }
    val addProfile: () -> Unit = {
        val returnToPicker = picking
        resetProfileView()
        picking = returnToPicker
        adding = true
    }
    Api.onSignedOut = signOut
    Api.onChangeServer = addProfile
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
        item != null && !mini -> { BackHandler { if (item.isAudioTrack) mini = true else stopPlayback() } } // the player itself is drawn after this `when`, so Mini player does not restart it
        person != null -> { BackHandler { person = null }; FadeIn { PersonScreen(person!!, onMovie = { person = null; show = null; movie = it }, onShow = { person = null; movie = null; show = it }) } }
        movie != null -> { BackHandler { movie = null }; FadeIn { MovieScreen(movie!!, onPlay = playSingle, onMovie = { movie = it }, onPerson = { person = it }) } }
        key != null -> { BackHandler { show = null }; FadeIn { ShowScreen(key, onPlay = playSingle, onPerson = { person = it }) } }
        read != null -> { val r = read!!; BackHandler { returnToReading = tab == "Reading"; read = null }
            when (r.first) { "book" -> BookScreen(r.second.toInt()); "comic" -> ComicScreen(r.second.toInt()); else -> PhotoScreen(r.second) } }
        pod != null -> { BackHandler { pod = null; podEpisode = null }; PodcastScreen(pod!!, podEpisode) }
        game != null -> { BackHandler { game = null }; GameScreen(game!!) }
        lst != null -> {
            val (kind, id) = lst!!
            BackHandler { listFocus = lst; lst = null }
            ListScreen(kind, id, listItemFocus, onPlay = { item, items ->
                listItemFocus = item.id
                startPlayback(item, items)
            }, onMovie = { item ->
                listItemFocus = item.id
                movie = item
            })
        }
        alb != null -> { BackHandler { album = null }; FadeIn { AlbumScreen(alb, onPlay = ::startPlayback) } }
        pinFor != null -> { val a = pinFor!!; BackHandler { pinFor = null; pinWrong = false }
            PinScreen(a.name, pinWrong, onSubmit = { pin -> scope.launch { if (Api.verifyPin(a, pin)) switchProfile(a) else pinWrong = true } }, onCancel = { pinFor = null; pinWrong = false }) }
        picking -> { BackHandler { picking = false }
            ProfileScreen(
                onPick = { account ->
                    if (account.token == Api.token) {
                        picking = false
                    } else {
                        scope.launch { if (Api.lockedFor(account)) pinFor = account else switchProfile(account) }
                    }
                },
                onAdd = addProfile,
                onSignOut = signOut,
            )
        }
        else -> androidx.compose.foundation.layout.Column {
            if (!browserFs) { TopBar(tab, { tab = it }, { picking = true }, nowPlaying = item?.takeIf { mini && it.isAudioTrack }?.title, onNowPlaying = { mini = false })
            UpdateBanner() }
            androidx.compose.runtime.key(rev) { androidx.compose.animation.Crossfade(tab, animationSpec = androidx.compose.animation.core.tween(200), label = "tab") { tab -> when (tab) {
                "Movies" -> MoviesTab({ movie = it }, playSingle)
                "Shows" -> ShowsTab { show = it }
                "Music" -> MusicTab({ album = it }, ::startPlayback, { goTab(it) })
                "Podcasts" -> PodcastsTab { pod = it }
                "Playlists", "Collections" -> {
                    val kind = if (tab == "Playlists") "playlists" else "collections"
                    ListsTab(kind, listFocus?.takeIf { it.first == kind }?.second, { listFocus = null }) { lst = kind to it }
                }
                "Games" -> GamesTab { game = it }
                "Reading" -> ReadingTab(
                    section = readingSection,
                    onSection = { readingSection = it },
                    restoreFocus = returnToReading,
                    onFocusRestored = { returnToReading = false },
                    onBook = { read = "book" to it.toString() },
                    onComic = { read = "comic" to it.toString() },
                    onAlbum = { read = "photos" to it },
                )
                "TV" -> guideState.SaveableStateProvider("guide") { TvTab(favs, favsReady, ::toggleFav, playSingle) }
                "Search" -> SearchTab(playSingle, { show = it })
                "Watchlist" -> WatchlistTab(playSingle)
                "History" -> HistoryTab(playSingle)
                "YouTube" -> YouTubeTab { u, t -> yt = u to t }
                "Browser" -> BrowserTab({ u, r, t -> webv = Triple(u, r, t) }, { browserFs = it })
                else -> HomeScreen(onPlay = playSingle, onShow = { show = it }, onExtra = { extra ->
                    extra.destination?.let { id ->
                        if (extra.type == "book") read = "book" to id.toString() else { pod = id; podEpisode = extra.id }
                    }
                }, onSignedOut = signOut)
            } } }
        }
    }
    if (item != null) androidx.compose.runtime.key(item.id) { PlayerScreen(item, onExit = ::stopPlayback, onZap = { d -> zap(item, d) }, chans = chans, onNumber = { t -> tuneNumber(item, t) }, onPick = { playing = it.asItem() }, pool = zapPool(item), favs = favs.toSet(), zapMode = zapMode, onFav = { toggleFav("l${-item.id}") }, onZapMode = { cycleZap() }, onNext = { playing = it }, hidden = mini, onMini = { mini = true }, queueNext = { cur -> queue.indexOfFirst { it.id == cur.id }.let { if (it >= 0) queue.getOrNull(it + 1) else null } }) }
    }
}
