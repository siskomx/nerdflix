package com.nerdflix.tv

import android.os.Bundle
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import android.content.Intent
import com.nerdflix.host.DeviceLibraryActivity
import com.nerdflix.host.HostEntry
import com.nerdflix.host.CombinedSource
import com.nerdflix.host.libraryQuery
import com.nerdflix.host.LibraryMode
import com.nerdflix.host.RegisteredServer
import com.nerdflix.host.SourceConnection
import com.nerdflix.host.selectLibrarySources
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.ui.zIndex
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.compose.ui.graphics.RectangleShape
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Surface
import androidx.tv.material3.SurfaceDefaults
import androidx.tv.material3.darkColorScheme
import androidx.tv.material3.lightColorScheme

class MainActivity : ComponentActivity() {
    private var hostSelection by mutableStateOf<HostEntry.Selection?>(null)
    internal var homePress by mutableStateOf<WatchNext.Request?>(null) // a title pressed on the TV's home screen

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        WatchNext.request(intent)?.let { homePress = it }
    }


    @Deprecated("Activity compatibility bridge")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == HostEntry.REQUEST && resultCode == RESULT_OK) {
            hostSelection = HostEntry.selection(data)
        }
    }

    @OptIn(ExperimentalTvMaterial3Api::class)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        androidx.core.view.WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = androidx.core.view.WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(androidx.core.view.WindowInsetsCompat.Type.systemBars())
        }
        HostEntry.track(this)
        if (savedInstanceState == null || Api.awayTooLong()) Api.unlocked = "" // opened anew, even if the app was still in memory
        Api.load(this)
        if (savedInstanceState == null) homePress = WatchNext.request(intent)
        if (Api.token.isNotEmpty()) lifecycleScope.launch { Api.refreshEndpoints() }
        setContent {
            var look by remember { mutableStateOf(TvLook()) }
            val accent = look.accent.removePrefix("#").toLongOrNull(16)?.let { Color(0xff000000L or it) } ?: TvDesign.accent
            val light = look.theme == "light"
            val onAccent = if (accent.luminance() > 0.179f) Color.Black else Color.White
            val background = if (light) Color(0xFFF4F4F4) else if (look.theme == "oled") Color.Black else TvDesign.background
            val scheme = if (light) lightColorScheme(primary = accent, onPrimary = onAccent, background = background)
                else darkColorScheme(
                    primary = accent, onPrimary = onAccent, background = background,
                    onBackground = TvDesign.text, surface = TvDesign.surface,
                    onSurface = TvDesign.text, surfaceVariant = TvDesign.raised,
                    onSurfaceVariant = TvDesign.secondary,
                )
            MaterialTheme(colorScheme = scheme) {
                Surface(Modifier.fillMaxSize(), shape = RectangleShape, colors = SurfaceDefaults.colors(containerColor = background,
                    contentColor = if (light) Color.Black else Color.White)) {
                    Root(hostSelection, look, { look = it }) { hostSelection = null }
                }
            }
        }
    }
}

private class ReaderSelection(val kind: String, val id: String, val owner: Api.PlaybackOwner)
private class PodcastSelection(val id: Int, val episode: Int?, val owner: Api.PlaybackOwner)
private class CombinedSelection(val sources: List<CombinedSource>, primaryGrant: CombinedPinGrant?) {
    val state = CombinedBrowseState(primaryGrant)
}
private class CombinedEntryPin(val label: String, val session: SourceConnection, val onVerified: (CombinedPinGrant) -> Unit)

private var nearbyOffered = false

@Composable
private fun Root(hostSelection: HostEntry.Selection?, look: TvLook, changeLook: (TvLook) -> Unit, selectionHandled: () -> Unit) {
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val activity = ctx as? MainActivity
    val runningHost by HostEntry.runningHost.collectAsState()
    val hostSettings: (() -> Unit)? = activity?.takeIf(HostEntry::available)?.let { a -> { HostEntry.open(a, HostEntry.REQUEST) } }
    val openDevice: () -> Unit = { ctx.startActivity(Intent(ctx, DeviceLibraryActivity::class.java)) }
    var paired by remember { mutableStateOf(Api.token.isNotEmpty()) }
    var connectPlayback by remember { mutableIntStateOf(0) }
    var playing by remember { mutableStateOf<Item?>(null) }
    var mini by remember { mutableStateOf(false) } // an audio track keeps playing while you browse (the player stays composed, 1 dp, out of focus)
    var browserFs by remember { mutableStateOf(false) } // the browser has a video full screen: hide the tab bar
    var webTitle by remember { mutableStateOf<WebCard?>(null) }
    var webv by remember { mutableStateOf<Triple<String, String, String>?>(null) } // a video the browser found: url, referer, title
    var person by remember { mutableStateOf<Person?>(null) }
    var movie by remember { mutableStateOf<Item?>(null) }
    var show by remember { mutableStateOf<String?>(null) }
    var pod by remember { mutableStateOf<PodcastSelection?>(null) }
    var read by remember { mutableStateOf<ReaderSelection?>(null) }
    fun openReader(kind: String, id: String) {
        read = ReaderSelection(kind, id, Api.mediaOwner(kind, id))
    }
    var album by remember { mutableStateOf<Album?>(null) }
    var queue by remember { mutableStateOf(emptyList<Item>()) }
    fun startPlayback(item: Item, sequence: List<Item> = emptyList()) {
        queue = sequence.map(Api::pin)
        mini = false
        playing = Api.pin(item)
    }
    val playSingle: (Item) -> Unit = { startPlayback(it) }
    fun playCombined(next: Item) {
        val active = playing
        val currentSource = active?.source?.owner?.serverId
        val nextSource = next.source?.owner?.serverId
        if (active == null || currentSource == nextSource) {
            startPlayback(next)
            return
        }
        val dialog = activity ?: return
        android.app.AlertDialog.Builder(dialog)
            .setTitle("Switch playback source?")
            .setMessage("Playing " + next.label + " will end the current playback.")
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Switch source") { _, _ ->
                if (playing === active) startPlayback(next)
            }.show()
    }
    var game by remember { mutableStateOf<Int?>(null) }
    var lst by remember { mutableStateOf<Pair<String, Int>?>(null) } // playlists / collections: kind to id
    var listItemFocus by remember(lst) { mutableStateOf<Int?>(null) }
    var listFocus by remember { mutableStateOf<Pair<String, Int>?>(null) }
    var tab by remember { mutableStateOf("Home") }
    var picking by remember { mutableStateOf(Api.token.isNotEmpty() && Api.accounts.size > 1) } // several profiles: ask who is watching first
    val signedOut = !paired && Api.accounts.isNotEmpty() // no profile is open, but some are saved: one has to be picked
    var yt by remember { mutableStateOf<Pair<String, String>?>(null) }
    var adding by remember { mutableStateOf(false) }
    var combined by remember { mutableStateOf<CombinedSelection?>(null) }
    var combinedPin by remember { mutableStateOf<CombinedEntryPin?>(null) }
    var addingTo by remember { mutableStateOf<String?>(null) } // the server a new profile is paired with; null asks which one
    var pinFor by remember { mutableStateOf<ProfileTile?>(null) }
    var tiles by remember { mutableStateOf<List<ProfileTile>?>(null) } // null: not a shared TV, so only the saved profiles
    var pickError by remember { mutableStateOf("") }
    var pinWrong by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    var rev by remember { mutableIntStateOf(0) } // bumps on profile change so every tab reloads for the new profile
    var readingSection by remember(rev) { mutableStateOf("Books") }
    var returnToReading by remember(rev) { mutableStateOf(false) }
    val guideState = androidx.compose.runtime.key(rev) { rememberSaveableStateHolder() }
    LaunchedEffect(paired) { if (paired && Api.accounts.none { it.token == Api.token }) { Api.remember(ctx); rev++ } }
    var lineup by remember { mutableStateOf(LiveGuide()) }
    fun lineupKey(item: Item) = Api.playbackOwner(item).liveProfile() to (item.overview == "radio")
    var chansKey by remember { mutableStateOf<Pair<LiveProfile?, Boolean>?>(null) }
    var lineupLoaded by remember { mutableStateOf(false) }
    val lineupReads = remember { Mutex() }
    fun lineupFor(item: Item) = lineup.takeIf { chansKey == lineupKey(item) }

    suspend fun loadChans(item: Item, refresh: Boolean = false) = lineupReads.withLock {
        val key = lineupKey(item)
        if (playing?.let(::lineupKey) != key || (!refresh && chansKey == key && lineupLoaded)) return@withLock
        try {
            val result = Api.liveNavigation(radio = if (key.second) "only" else "no", owner = Api.playbackOwner(item)) { first ->
                if (chansKey != key && playing?.let(::lineupKey) == key) {
                    lineup = first
                    chansKey = key
                    lineupLoaded = false
                }
            }
            if (playing?.let(::lineupKey) == key) {
                lineup = result
                chansKey = key
                lineupLoaded = result.complete
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            if (chansKey == key && (error is Api.Unauthorized || error.message in setOf("HTTP 401", "HTTP 403", "HTTP 404", "HTTP 410"))) {
                lineup = LiveGuide()
                chansKey = null
                lineupLoaded = false
            }
        }
    }

    fun continueLive(item: Item, channel: LiveChannel) {
        val next = channel.asItem(radio = item.overview == "radio")
        playing = Api.playbackOwner(item).item(next)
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
        val owner = Api.playbackOwner()
        val keys = favs.toList()
        scope.launch {
            favWrites.withLock {
                if (profileRev == rev) runCatching { Api.saveFavs(keys, owner) }
            }
        }
    }
    fun sameSelectedProfile(item: Item): Boolean {
        val owner = item.source?.owner ?: return true
        val selected = Api.selectedServer() ?: return false
        return selected.id == owner.serverId && selected.selectedProfile == owner.profileId
    }
    val playerFavourites = remember { mutableStateMapOf<Pair<String, String>, Set<String>>() }
    fun favouriteKey(item: Item) = item.source?.owner?.let { it.serverId to it.profileId }
    fun favouritesFor(item: Item): Set<String> =
        if (sameSelectedProfile(item)) favs.toSet() else favouriteKey(item)?.let { playerFavourites[it] }.orEmpty()

    fun togglePlayerFavourite(item: Item) {
        val channel = "l${-item.id}"
        if (sameSelectedProfile(item)) {
            toggleFav(channel)
            return
        }
        val key = favouriteKey(item) ?: return
        val owner = Api.playbackOwner(item)
        scope.launch {
            favWrites.withLock {
                runCatching {
                    val current = Api.favs(owner).toMutableSet()
                    if (!current.remove(channel)) current.add(channel)
                    Api.saveFavs(current, owner)
                    playerFavourites[key] = current
                    if (sameSelectedProfile(item)) {
                        favs.clear()
                        favs.addAll(current)
                        favVersion++
                    }
                }
            }
        }
    }

    var zapMode by remember { mutableStateOf("All") }
    fun zap(cur: Item, direction: Int, state: LiveZap) = scope.launch {
        var channels = lineupFor(cur)?.channels.orEmpty()
        var target = if (direction < 0) state.previous else state.next
        val wraps = if (direction < 0) target == channels.lastOrNull()?.id else target == channels.firstOrNull()?.id
        if (chansKey != lineupKey(cur) || !lineupLoaded && (target == null || wraps)) {
            loadChans(cur)
            channels = lineupFor(cur)?.channels.orEmpty()
            val updated = LiveSelection.zap(channels.map(LiveChannel::choice), zapMode, favouritesFor(cur), -cur.id)
            target = if (direction < 0) updated.previous else updated.next
        }
        if (playing === cur) channels.firstOrNull { it.id == target }?.let { continueLive(cur, it) }
    }
    fun stopPlayback() {
        SleepTimer.clear()
        playing = null
        mini = false
        queue = emptyList()
    }
    fun resetProfileView(keepPlayback: Boolean = false) {
        if (!keepPlayback) {
            stopPlayback()
            playerFavourites.clear()
        }
        combined = null
        combinedPin = null
        person = null
        movie = null
        webTitle = null
        show = null
        pod = null
        read = null
        album = null
        game = null
        lst = null
        listFocus = null
        webv = null
        yt = null
        browserFs = false
        tab = "Home"
        if (!keepPlayback) {
            lineup = LiveGuide()
            chansKey = null
            lineupLoaded = false
        }
        favs.clear()
        favVersion++
        zapMode = "All"
        picking = false
        pinFor = null
        pinWrong = false
    }
    fun switchProfile(account: Account) {
        resetProfileView()
        Api.switchTo(ctx, account)
        paired = true
        rev++
    }
    fun closeProfile() {
        val music = playing?.isAudioTrack == true
        resetProfileView(keepPlayback = music)
        mini = music
        adding = false
        Api.close(ctx)
        paired = false
        rev++
    }
    androidx.lifecycle.compose.LifecycleStartEffect(Unit) {
        if (Api.awayTooLong()) {
            combined = null // it keeps the PINs entered for its libraries
            combinedPin = null
            // A paused video may come from a library that was opened there with its PIN.
            if (playing?.let { !it.isAudioTrack && !sameSelectedProfile(it) } == true) stopPlayback()
            if (Api.needsPin()) closeProfile()
        }
        onStopOrDispose { Api.left() }
    }
    LaunchedEffect(picking, signedOut, rev) {
        pickError = ""
        tiles = null
        if (picking || signedOut) tiles = Api.sharedTiles()
    }
    /** Switches to a saved profile, or signs a shared TV in to a new one. False when the server refuses. */
    suspend fun openTile(tile: ProfileTile, pin: String? = null): Boolean {
        val saved = tile.account
        if (saved != null) {
            if (pin != null && !Api.verifyPin(saved, pin)) return false
            if (pin != null) Api.unlocked = saved.token
            switchProfile(saved)
            return true
        }
        val offered = tile.offered ?: return false
        if (!Api.openProfile(ctx, offered, pin)) return false
        resetProfileView()
        paired = true
        rev++
        return true
    }
    fun pickTile(tile: ProfileTile) {
        pickError = ""
        val saved = tile.account
        val offered = tile.offered
        when {
            saved != null && saved.token == Api.token -> picking = false
            saved == null && offered?.allowed == false ->
                pickError = "${tile.name} has no PIN. Add one in the web app, or open it from a grown-up's profile."
            else -> scope.launch {
                val locked = if (offered != null) offered.locked else saved != null && (Api.lockedFor(saved) ?: run {
                    pickError = "Couldn't reach the server to open ${tile.name}. Try again."
                    return@launch
                })
                if (locked) pinFor = tile
                else if (!openTile(tile)) pickError = "Couldn't open ${tile.name}. Try again."
            }
        }
    }
    fun enterCombined(mesh: Boolean = false, search: String = "") {
        val a = activity ?: return
        fun unavailable(message: String) {
            android.app.AlertDialog.Builder(a)
                .setTitle("All libraries")
                .setMessage(message)
                .setPositiveButton("OK", null)
                .show()
        }
        val initial = Api.selectedServer()
        val current = initial?.session()
        if (initial == null || current == null || current.credential.isBlank()) {
            unavailable(
                if (Api.savedLibrariesAvailable()) "Open a paired library first, then choose All libraries."
                else "This TV couldn’t load its saved libraries. Reopen Nerdflix and try again.",
            )
            return
        }
        val mode = if (mesh || initial.local || HostEntry.mode == HostEntry.MESH) LibraryMode.MESH else LibraryMode.CLIENT
        fun stillSelected() = Api.selectedServer()?.session()?.let {
            it.owner == current.owner && it.origin == current.origin && it.matchesCredential(current.credential)
        } == true
        fun chooseLibraries(primaryGrant: CombinedPinGrant?) {
            if (!stillSelected()) return
            val servers = Api.servers()
            val candidates = selectLibrarySources(mode, servers, listOf(initial.id) + servers.map { it.id }) {
                it.profiles.any { profile -> profile.credential.isNotBlank() }
            }
            if (candidates == null) {
                unavailable("Start hosting on this TV to combine its library with paired servers.")
                return
            }
            val choices = candidates.mapNotNull { id ->
                servers.firstOrNull { it.id == id && !it.local && (mode == LibraryMode.MESH || it.id != initial.id) }
            }
            if (mode == LibraryMode.CLIENT && choices.isEmpty()) {
                unavailable("Pair another server to browse its library alongside this one.")
                return
            }
            val picked = mutableMapOf<String, String>()
            fun chooseProfiles() {
                if (!stillSelected()) return
                val dialog = android.app.AlertDialog.Builder(a)
                    .setTitle(if (mode == LibraryMode.MESH) "Add paired profiles to This device" else "Choose a paired profile for each library")
                    .setItems(choices.map { server ->
                        val profile = server.profiles.firstOrNull { it.id == picked[server.id] }
                        "${server.label} · ${profile?.label ?: "Excluded"}"
                    }.toTypedArray()) { _, serverIndex ->
                        val server = choices[serverIndex]
                        android.app.AlertDialog.Builder(a).setTitle(server.label)
                            .setItems((listOf("Exclude") + server.profiles.map { it.label }).toTypedArray()) { _, profileIndex ->
                                if (profileIndex == 0) picked.remove(server.id)
                                else picked[server.id] = server.profiles[profileIndex - 1].id
                                chooseProfiles()
                            }.setNegativeButton("Back") { _, _ -> chooseProfiles() }
                            .setOnCancelListener { chooseProfiles() }.show()
                    }
                    .setNegativeButton("Cancel", null).setPositiveButton("Open") { _, _ ->
                        if (!stillSelected()) return@setPositiveButton
                        val records = Api.servers()
                        val profiles = records.mapNotNull { server ->
                            val session = when {
                                server.id == initial.id && (server.local || mode == LibraryMode.CLIENT ||
                                    picked[server.id] == current.owner.profileId) -> current
                                server.local -> server.session()
                                else -> picked[server.id]?.let { server.session(it) }
                            }
                            session?.takeIf { it.credential.isNotBlank() }?.let {
                                server.id to CombinedSource(server.label, it)
                            }
                        }.toMap()
                        val pickedIds = records.map { it.id }.filter(picked::containsKey)
                        val requested = if (mode == LibraryMode.CLIENT) listOf(initial.id) + pickedIds else pickedIds
                        val selected = selectLibrarySources(mode, records, requested) { it.id in profiles }
                            ?.mapNotNull(profiles::get)
                        if (!selected.isNullOrEmpty() && (mode == LibraryMode.MESH || selected.size > 1)) {
                            if (mode == LibraryMode.MESH) HostEntry.mode = HostEntry.MESH
                            combined = CombinedSelection(selected, primaryGrant).also {
                                // Only dispatch after the existing source picker and PIN checks.
                                it.state.search = libraryQuery(search)
                                it.state.changeMode(it.state.search, false)
                            }
                        } else {
                            unavailable("The selected libraries are unavailable. Check their connections and try again.")
                        }
                    }.show()
                dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).isEnabled = mode == LibraryMode.MESH || picked.isNotEmpty()
            }
            chooseProfiles()
        }
        scope.launch {
            val access = combinedAccess(current)
            if (!stillSelected()) return@launch
            when (access) {
                CombinedAccess.Open -> chooseLibraries(null)
                CombinedAccess.PinRequired -> {
                    val profile = initial.profiles.first { it.id == current.owner.profileId }
                    combinedPin = CombinedEntryPin(profile.label, current, ::chooseLibraries)
                }
                CombinedAccess.Unavailable -> unavailable("Connect to the current server and open a verified adult profile to use All libraries.")
            }
        }
    }
    fun returnToClient() {
        if (!Api.hasLocalServer()) return
        val localPlayback = playing?.source?.owner?.serverId?.startsWith("local:") == true
        Api.returnToClient()
        resetProfileView(keepPlayback = !localPlayback)
        adding = false
        paired = Api.token.isNotEmpty()
        rev++
    }
    LaunchedEffect(Unit) {
        HostEntry.runningHost.collect { if (Api.hasLocalServer() && Api.servers().none { it.local }) returnToClient() }
    }
    LaunchedEffect(hostSelection) {
        when (val selection = hostSelection ?: return@LaunchedEffect) {
            HostEntry.Selection.Client -> returnToClient()
            is HostEntry.Selection.Local -> {
                if (Api.enterLocal(selection.address, selection.device, selection.hostId)) {
                    resetProfileView(keepPlayback = true)
                    adding = false
                    paired = Api.token.isNotEmpty()
                    rev++
                    if (selection.mesh) enterCombined(mesh = true)
                } else {
                    android.widget.Toast.makeText(ctx, "Could not open the local library. Check the running host and app build.", android.widget.Toast.LENGTH_LONG).show()
                }
            }
        }
        selectionHandled()
    }

    fun connectLibrary() {
        resetProfileView(keepPlayback = true)
        addingTo = null
        adding = true
    }

    // Offer other Nerdflix libraries on the home network once per launch; pairing still needs approval on that library.
    LaunchedEffect(paired) {
        if (!paired || nearbyOffered) return@LaunchedEffect
        nearbyOffered = true
        val prefs = ctx.getSharedPreferences("hmp", 0)
        val declined = prefs.getStringSet("nearby_declined", emptySet()).orEmpty()
        val known = Api.servers().map { it.origin.trimEnd('/') }.toSet()
        val fresh = runCatching { com.nerdflix.discovery.advertisedServers(ctx) }.getOrDefault(emptyList())
            .map { it.trimEnd('/') }.filter { it !in known && it !in declined }
        val origin = fresh.firstOrNull() ?: return@LaunchedEffect
        val host = activity ?: return@LaunchedEffect
        android.app.AlertDialog.Builder(host).setTitle("Another Nerdflix library nearby")
            .setMessage("$origin is on your network. Connect to it to browse its media here.")
            .setNegativeButton("Not now") { _, _ -> prefs.edit().putStringSet("nearby_declined", declined + origin).apply() }
            .setPositiveButton("Connect") { _, _ -> connectLibrary() }.show()
    }

    fun switchLibrary(id: String) {
        if (Api.selectServer(id)) {
            resetProfileView(keepPlayback = true)
            paired = Api.token.isNotEmpty()
            rev++
        }
    }

    fun chooseServer() {
        val a = activity ?: return
        val sources = Api.servers()
        val choices = buildList<Pair<String, () -> Unit>> {
            for (server in sources) {
                if (server.local) {
                    hostSettings?.let { add(server.label to it) }
                } else add(server.label to { switchLibrary(server.id) })
            }
            add("Connect another library" to ::connectLibrary)
            hostSettings?.let { add("Server settings" to it) }
            if (paired) add("All libraries" to { enterCombined() }) else add("This TV & USB" to openDevice)
        }
        val dialog = android.app.AlertDialog.Builder(a).setTitle("Libraries")
            .setItems(choices.map { it.first }.toTypedArray()) { _, index -> choices[index].second() }
        val remotes = sources.filterNot { it.local }
        if (remotes.isNotEmpty()) dialog.setNeutralButton("Manage server") { _, _ ->
            android.app.AlertDialog.Builder(a).setTitle("Manage a saved server")
                .setItems(remotes.map { it.label }.toTypedArray()) { _, index ->
                    val server = remotes[index]
                    val name = android.widget.EditText(a).apply {
                        setText(server.label)
                        filters = arrayOf(android.text.InputFilter.LengthFilter(80))
                        setSingleLine()
                    }
                    android.app.AlertDialog.Builder(a).setTitle("Manage ${server.label}").setView(name)
                        .setNegativeButton("Cancel", null)
                        .setPositiveButton("Rename") { _, _ -> Api.renameServer(server.id, name.text.toString()) }
                        .setNeutralButton("Forget") { _, _ ->
                            android.app.AlertDialog.Builder(a).setTitle("Forget ${server.label}?")
                                .setMessage("This TV will need to pair again to open this library.")
                                .setNegativeButton("Cancel", null).setPositiveButton("Forget") { _, _ ->
                                    val preserve = playing?.source?.owner?.serverId != server.id
                                    Api.forgetServer(server.id)
                                    resetProfileView(keepPlayback = preserve)
                                    paired = Api.token.isNotEmpty()
                                    rev++
                                }.show()
                        }.show()
                }.show()
        }
        dialog.show()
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
        addingTo = Api.selectedServer()?.takeUnless(RegisteredServer::local)?.origin
        adding = true
    }
    Api.onSignedOut = signOut
    Api.onChangeServer = { addProfile(); addingTo = null }
    suspend fun tuneNumber(cur: Item, typed: String): Boolean {
        val owner = Api.playbackOwner(cur)
        fun target(): LiveChannel? {
            val guide = lineupFor(cur) ?: return null
            val previous = if (typed == "0") {
                LiveHistory.candidates(LiveHistory.ids(ctx, owner), guide.recent)
            } else emptyList()
            val id = LiveSelection.number(guide.channels.map(LiveChannel::choice), typed, -cur.id, previous)
            return guide.channels.firstOrNull { it.id == id }
        }
        val channel = target() ?: run {
            loadChans(cur)
            target()
        } ?: return false
        if (playing !== cur) return false
        if (channel.id != -cur.id) continueLive(cur, channel)
        return true
    }
    val item = playing
    LaunchedEffect(item?.id, item?.source?.owner) {
        item?.takeIf { it.isAudioTrack }?.let { recordMusicPlay(ctx, it) }
    }
    LaunchedEffect(item?.takeIf { it.type == "live" }?.let(::lineupKey), rev) {
        if (item?.type == "live") {
            loadChans(item)
            val key = favouriteKey(item)
            if (key != null && !sameSelectedProfile(item)) {
                favWrites.withLock {
                    runCatching { Api.favs(Api.playbackOwner(item)) }.getOrNull()?.let { playerFavourites[key] = it.toSet() }
                }
            }
            while (true) {
                delay(600_000)
                loadChans(item, refresh = true)
            }
        }
    }
    val featureOwner = remember(rev, paired) { Api.mediaOwner("features", "") }
    val browserPage = remember(featureOwner) { BrowserPage() }
    val presentation = remember(featureOwner) { TvPresentation(ctx, featureOwner) }
    var viewer by remember(featureOwner) { mutableStateOf<Me?>(null) }
    val childProfile = viewer?.profileKids == true
    val adult = viewer?.let { it.profileKids == false && !it.locked } == true
    LaunchedEffect(featureOwner, paired) {
        // Keep asking until the server says whether this profile has a PIN.
        while (paired && viewer == null) try {
            val me = Api.profileViewer(featureOwner)
            if (featureOwner.credential == Api.token && !Api.admit(me.hasPin, me.profileKids == true)) { closeProfile(); return@LaunchedEffect }
            viewer = me
            if (viewer?.profileKids == true && tab !in listOf("Home", "Movies", "Shows", "Search")) tab = "Home"
        } catch (e: CancellationException) { throw e }
        catch (_: Api.Unauthorized) { return@LaunchedEffect }
        catch (_: Exception) { delay(5_000) /* Content visibility remains enforced by the server. */ }
    }
    var profileFeatures by remember(featureOwner) { mutableStateOf(false) }
    LaunchedEffect(featureOwner) {
        changeLook(TvLook())
        if (paired) try {
            changeLook(Api.profileLook(featureOwner))
            profileFeatures = true
        } catch (error: kotlinx.coroutines.CancellationException) { throw error }
        catch (_: Exception) {}
    }
    // Titles behind a PIN stay off the TV's home screen.
    val publish = paired && viewer?.hasPin == false
    LaunchedEffect(featureOwner, viewer) { if (!paired || viewer?.hasPin == true) WatchNext.show(ctx, featureOwner, emptyList()) }
    val press = activity?.homePress
    LaunchedEffect(press, featureOwner, viewer, picking) {
        if (press == null || viewer == null || picking || adding || pinFor != null) return@LaunchedEffect
        activity.homePress = null
        val owner = featureOwner.connection?.owner
        if (owner?.serverId != press.server || owner.profileId != press.profile || viewer?.hasPin == true) return@LaunchedEffect
        try {
            val next = Api.resumeItem(Api.mediaOwner("media", press.id.toString()), press.id)
            webv = null
            yt = null
            startPlayback(next)
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { /* The title is gone or the server is off: stay on Home. */ }
    }
    val goTab: (String) -> Unit = { destination ->
        if (destination == "Books" || destination == "Photos") {
            readingSection = destination
            tab = "Reading"
        } else tab = destination
    }
    var navigation by remember(featureOwner) { mutableStateOf<TvMenu?>(null) }
    LaunchedEffect(featureOwner, adult) {
        if (adult) try {
            val menu = TvMenu(ctx, featureOwner, viewer!!.profile, Api.navigation(featureOwner))
            navigation = menu
            menu.layout?.start?.let { if (tab == "Home") goTab(menu.route(it)) }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { /* Older servers keep the original header. */ }
    }
    val connectPrefs = remember { ctx.getSharedPreferences("hmp", 0) }
    var connectEnabled by remember { mutableStateOf(connectPrefs.getBoolean("connect_receiver", true)) }
    var connectName by remember { mutableStateOf(connectPrefs.getString("connect_name", null) ?: "Nerdflix TV") }
    val currentConnectName = rememberUpdatedState(connectName)
    val receiver = remember(featureOwner, connectEnabled) { TvReceiver() }
    var remoteSearch by remember(featureOwner) { mutableStateOf<Pair<String, String>?>(null) }
    fun revealRemoteTab(target: String) {
        stopPlayback()
        combined = null
        webTitle = null
        webv = null
        yt = null
        person = null
        movie = null
        show = null
        read = null
        pod = null
        game = null
        lst = null
        album = null
        browserFs = false
        tab = target
    }
    val canReceive = paired && adult && !adding && !picking && pinFor == null && combinedPin == null && connectEnabled
    fun openRemote(address: String): Boolean {
        return if (!canReceive || !browserPage.openFromConnect(address)) false
        else { revealRemoteTab("Browser"); true }
    }
    val receiveOwner = rememberUpdatedState(featureOwner.takeIf { canReceive })
    val receive = rememberUpdatedState<suspend (ConnectCommand) -> Boolean> { command ->
        if (!canReceive) false
        else when (command.action) {
            "open" -> command.url?.let(::openRemote) ?: false
            "play" -> {
                val next = command.media?.let { Api.connectItem(featureOwner, it) }
                if (next == null || receiveOwner.value !== featureOwner || Api.token != featureOwner.credential) false
                else {
                    webv = null
                    yt = null
                    connectPlayback++
                    startPlayback(next)
                    true
                }
            }
            "text" -> {
                val query = command.text?.takeIf { it.isNotBlank() && it.length <= 512 }
                if (query == null) false
                else {
                    remoteSearch = command.id to query
                    revealRemoteTab("Search")
                    true
                }
            }
            else -> receiver.playerCommand?.invoke(command) ?: false
        }
    }
    // Older players still use the paired-device handoff endpoint.
    LaunchedEffect(featureOwner, canReceive, activity) {
        if (canReceive && activity != null) activity.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                val pending = try { Api.handoff() }
                catch (e: CancellationException) { throw e }
                catch (_: Exception) { null }
                if (pending != null && receiveOwner.value === featureOwner && Api.token == featureOwner.credential) {
                    playSingle(pending)
                }
                delay(5000)
            }
        }
    }
    LaunchedEffect(receiver, canReceive, activity) {
        if (canReceive && activity != null) {
            receiver.listen(activity.lifecycle, featureOwner, { currentConnectName.value }) { command ->
                if (receiveOwner.value === featureOwner && Api.token == featureOwner.credential) receive.value(command)
                else false
            }
        }
    }
    val key = show
    val alb = album
    val languagePrompt = rememberTvLanguagePrompt(featureOwner, paired && !adding && !picking &&
        pinFor == null && combinedPin == null && combined == null && !browserFs && item == null &&
        webv == null && yt == null && webTitle == null && person == null && movie == null &&
        key == null && read == null && pod == null && game == null && lst == null && alb == null)
    Box(Modifier.fillMaxSize()) {
    when {
        adding || !paired && !signedOut -> {
            BackHandler(enabled = adding) { adding = false }
            PairScreen(
                onPaired = { Api.unlocked = Api.token; paired = true; adding = false; picking = false; rev++ },
                onDevice = openDevice,
                onHost = hostSettings,
                server = addingTo.takeIf { adding },
                onCancel = { adding = false },
            )
        }
        webv != null -> { BackHandler { webv = null }; WebPlayer(webv!!.first, webv!!.second, webv!!.third) }
        yt != null -> { BackHandler { yt = null }; YtPlayer(yt!!.first, yt!!.second) }
        item != null && !mini -> { BackHandler { if (item.isAudioTrack) mini = true else stopPlayback() } } // the player itself is drawn after this `when`, so Mini player does not restart it
        webTitle != null -> {
            BackHandler { webTitle = null }
            WebTitle(checkNotNull(webTitle), featureOwner, playSingle)
        }
        person != null -> { BackHandler { person = null }; FadeIn { PersonScreen(person!!, onMovie = { person = null; show = null; movie = it }, onShow = { person = null; movie = null; show = it }) } }
        movie != null -> { BackHandler { movie = null }; FadeIn { MovieScreen(movie!!, onPlay = playSingle, onBack = { movie = null }, onMovie = { movie = it }, onPerson = { person = it }) } }
        key != null -> { BackHandler { show = null }; FadeIn { ShowScreen(key, onPlay = playSingle, onBack = { show = null }, onPerson = { person = it }) } }
        read != null -> { val r = read!!; BackHandler { returnToReading = tab == "Reading"; read = null }
            when (r.kind) {
                "book" -> BookScreen(r.id.toInt(), r.owner)
                "comic" -> ComicScreen(r.id.toInt(), r.owner)
                else -> PhotoScreen(r.id, r.owner)
            }
        }
        pod != null -> {
            val selection = pod!!
            BackHandler { pod = null }
            PodcastScreen(selection.id, selection.episode, selection.owner)
        }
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
            PinScreen(a.name, pinWrong, onSubmit = { pin -> scope.launch { if (!openTile(a, pin)) pinWrong = true } }, onCancel = { pinFor = null; pinWrong = false }) }
        combined != null -> {
            val selection = combined!!
            BackHandler { combined = null }
            CombinedLibrary(selection.sources, selection.state, ::playCombined)
        }
        picking || signedOut -> { BackHandler(enabled = !signedOut) { picking = false }
            ProfileScreen(
                tiles = tiles ?: profileTiles(Api.accounts, Api.token, emptyList()),
                onPick = ::pickTile,
                onAdd = addProfile.takeIf { tiles == null },
                message = pickError,
                onSignOut = signOut.takeUnless { signedOut },
                onLibraries = ::chooseServer,
                child = childProfile,
                onManage = if (adult) ({ picking = false; tab = "Settings" }) else null,
            )
        }
        languagePrompt != null -> TvLanguageOnboarding(languagePrompt)
        childProfile && tab == "Home" -> KidsScreen(onPlay = playSingle, onShow = { show = it },
            onProfile = { picking = true }, onSignedOut = signOut, onTab = goTab, publish = publish)
        else -> Column {
            val topSelection = remember { FocusRequester() }
            val subSelection = remember { FocusRequester() }
            var navHasFocus by remember { mutableStateOf(false) }
            var homeFocusRequest by remember { mutableIntStateOf(0) }
            val hasSubmenu = subTabs(tab) != null
            fun focusSelectedTab() = runCatching {
                (if (hasSubmenu) subSelection else topSelection).requestFocus()
            }.getOrDefault(false)
            LaunchedEffect(homeFocusRequest, rev) {
                if (!browserFs) focusSelectedTab()
            }
            BackHandler(enabled = !browserFs && !(navHasFocus && tab == "Home")) {
                if (navHasFocus || !focusSelectedTab()) {
                    tab = "Home"
                    homeFocusRequest++
                }
            }
            val bookmarks = remember(featureOwner) { TvBookmarks(ctx, featureOwner) }
            val update = androidx.compose.runtime.key(featureOwner) {
                val updateScope = rememberCoroutineScope()
                remember { if (Updater.supported(ctx)) TvUpdate(ctx, featureOwner, updateScope) else null }
            }
            LaunchedEffect(bookmarks, tab) {
                if (tab == "Browser" || tab == "Settings") bookmarks.refresh()
            }
            LaunchedEffect(update) { update?.check(manual = false) }
            if (!browserFs) {
                Column(Modifier.zIndex(1f).onFocusChanged { navHasFocus = it.hasFocus }.focusGroup()) {
                    if (childProfile) KidsNavigation(tab, goTab, { picking = true }, topSelection)
                    else TopBar(
                        tab, navigation?.top(), goTab, onProfile = { picking = true }, onLibraries = ::chooseServer,
                        onDevice = openDevice, topSelection = topSelection, subSelection = subSelection,
                        serverName = Api.selectedServer()?.label, hosting = runningHost != null,
                        nowPlaying = item?.takeIf { mini && it.isAudioTrack }?.title,
                        onNowPlaying = { mini = false },
                    )
                }
                if (update != null && tab != "Settings") UpdateBanner(update)
            }
            Box(Modifier.fillMaxSize().focusProperties {
                onExit = {
                    if (!browserFs && requestedFocusDirection == FocusDirection.Up) focusSelectedTab()
                }
            }.focusGroup()) {
            val selectedTab = tab
            androidx.compose.runtime.key(rev) { androidx.compose.animation.Crossfade(tab, animationSpec = androidx.compose.animation.core.tween(TvDesign.transition), label = "tab") { tab -> when (tab) {
                "More" -> navigation?.let { MoreSections(it, goTab) }
                "Library" -> LibraryHub(goTab, ::chooseServer, { enterCombined() }, ::switchLibrary, hostSettings, openDevice, ::connectLibrary, { movie = it }, playSingle)
                "Movies" -> MoviesTab({ movie = it }, playSingle)
                "Web" -> WebCatalogue(featureOwner) { webTitle = it }
                "Settings" -> ProfileSettings(featureOwner, navigation, look, changeLook, ::chooseServer, bookmarks, update, hostSettings, onAddLibrary = ::connectLibrary, onCombine = { enterCombined() },
                    connectEnabled = connectEnabled, onConnectEnabled = {
                        connectEnabled = !connectEnabled
                        connectPrefs.edit().putBoolean("connect_receiver", connectEnabled).apply()
                    }, connectName = connectName, onRenameConnect = activity?.let { a ->
                        {
                            val field = android.widget.EditText(a).apply {
                                setSingleLine()
                                filters = arrayOf(android.text.InputFilter.LengthFilter(48))
                                setText(connectName)
                                setSelection(text.length)
                            }
                            android.app.AlertDialog.Builder(a).setTitle("Nerdflix Connect device name").setView(field)
                                .setNegativeButton("Cancel", null)
                                .setPositiveButton("Save") { _, _ ->
                                    connectName = field.text.toString().filterNot(Char::isISOControl).trim().ifBlank { "Nerdflix TV" }
                                    connectPrefs.edit().putString("connect_name", connectName).apply()
                                }.show()
                            Unit
                        }
                    })
                "Shows" -> ShowsTab(onPlay = playSingle) { show = it }
                "Music" -> MusicLanding(onAlbum = { album = it }, onPlay = ::startPlayback, onTab = goTab,
                    onNowPlaying = if (mini && item?.isAudioTrack == true) ({ mini = false }) else null)
                "Albums" -> MusicTab({ album = it }, ::startPlayback, presentation.coverflow)
                "Radio" -> RadioTab { startPlayback(it, emptyList()) }
                "Music videos" -> SideVideosTab("music", playSingle)
                "Home videos" -> SideVideosTab("home", playSingle)
                "Podcasts" -> PodcastsTab { pod = PodcastSelection(it, null, Api.mediaOwner("podcast", it.toString())) }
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
                    onBook = { openReader("book", it.toString()) },
                    onComic = { openReader("comic", it.toString()) },
                    onAlbum = { openReader("photos", it) },
                )
                "TV" -> guideState.SaveableStateProvider("guide") {
                    val guideRevision = remember { rev }
                    TvTab(favs, favsReady, { if (rev == guideRevision) toggleFav(it) }, playSingle)
                }
                "Search" -> guideState.SaveableStateProvider("search") { SearchTab(playSingle, { show = it }, onMovie = { movie = it },
                    onSearchLibraries = if (adult && Api.servers().size > 1) ({ query -> enterCombined(search = query) }) else null, remoteSearch = remoteSearch) }
                "Watchlist" -> WatchlistTab(playSingle)
                "History" -> HistoryTab(playSingle)
                "YouTube" -> YouTubeTab { u, t -> yt = u to t }
                "Browser" -> androidx.compose.runtime.key(browserPage.remoteNavigation) {
                    BrowserTab(featureOwner, browserPage, bookmarks, activity?.lifecycle?.takeIf { canReceive && selectedTab == "Browser" }, { u, r, t -> webv = Triple(u, r, t) }, { browserFs = it })
                }
                else -> HomeScreen(publish = publish, onMovie = { movie = it }, coverflow = presentation.coverflow, onPlay = playSingle, onShow = { show = it }, onExtra = { extra, owner ->
                    extra.destination?.let { id ->
                        val mediaOwner = owner.forMedia(extra.type, id.toString())
                        if (extra.type == "book") read = ReaderSelection("book", id.toString(), mediaOwner)
                        else pod = PodcastSelection(id, extra.id, mediaOwner)
                    }
                }, onLibraries = ::chooseServer, onDevice = openDevice, onSignedOut = signOut)
            } } }
            }
        }
    }
    if (item != null) androidx.compose.runtime.key(item.source?.owner ?: item.id, connectPlayback) {
        val controller = combined
        val owner = item.source?.owner
        val refreshSource = controller?.sources?.firstOrNull {
            owner != null && it.session.owner.serverId == owner.serverId && it.session.owner.profileId == owner.profileId
        }
        val guide = if (item.type == "live") lineupFor(item) else null
        val channels = guide?.channels.orEmpty()
        val playerFavs = favouritesFor(item)
        val navigation = remember(channels, playerFavs, zapMode, item.id) {
            if (channels.isEmpty()) LiveZap()
            else LiveSelection.zap(channels.map(LiveChannel::choice), zapMode, playerFavs, -item.id)
        }
        val playbackOwner = Api.playbackOwner(item)
        val connectsPlayback = if (featureOwner.connection != null) sameSelectedProfile(item)
            else playbackOwner.connection == null && playbackOwner.credential == featureOwner.credential &&
                playbackOwner.origins.any { it in featureOwner.origins }
        PlayerScreen(item, receiver = receiver.takeIf { canReceive && connectsPlayback && webv == null && yt == null }, onExit = ::stopPlayback, onZap = { direction -> zap(item, direction, navigation) },
            chans = channels, recent = guide?.recent.orEmpty(), onNumber = { tuneNumber(item, it) },
            onPick = { continueLive(item, it) }, navigation = navigation, favs = playerFavs, zapMode = zapMode,
            onFav = { togglePlayerFavourite(item) }, onZapMode = { zapMode = navigation.nextMode },
            onNext = { playing = it }, hidden = mini, onMini = { mini = true }, queue = queue, queueNext = { cur -> queue.indexOfFirst { it.id == cur.id && it.source?.owner == cur.source?.owner }.let { if (it >= 0) queue.getOrNull(it + 1) else null } }, profileAutoSkip = look.autoskip.takeIf { profileFeatures }, onProfileLook = changeLook, onProgressSettled = {
            if (controller != null && refreshSource != null) scope.launch {
                if (combined === controller) controller.state.reload.trySend(listOf(refreshSource))
            }
        })
    }
    combinedPin?.let { request ->
        CombinedPinDialog(request.label, request.session, onCancel = { combinedPin = null }) { grant ->
            if (combinedPin === request) {
                combinedPin = null
                request.onVerified(grant)
            }
        }
    }
    }
}
