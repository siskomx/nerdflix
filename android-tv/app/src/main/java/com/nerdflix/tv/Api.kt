package com.nerdflix.tv

import android.content.Context
import com.nerdflix.host.HostEntry
import com.nerdflix.host.MediaOwner
import com.nerdflix.host.RegisteredProfile
import com.nerdflix.host.RegisteredServer
import com.nerdflix.host.ServerRegistry
import com.nerdflix.host.SourceConnection
import com.nerdflix.host.checkedOrigin
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

@Serializable data class Progress(val pos: Double = 0.0, val duration: Double = 0.0, val watched: Boolean = false, val resumable: Boolean = false)
@Serializable data class TitlePresentation(
    val action: String,
    val remainingMinutes: Int? = null,
    val progressPercent: Int? = null,
)
@Serializable data class Item(
    val id: Int, val type: String, val title: String, val year: Int? = null, val season: Int? = null, val episode: Int? = null,
    val poster: String? = null, val backdrop: String? = null, val overview: String? = null, val duration: Double? = null, val progress: Progress? = null, val art: String? = null,
    val rating: Double? = null, val certification: String? = null, val nextUp: Boolean = false,
    @kotlinx.serialization.Transient val source: SourceConnection? = null,
    val tmdbId: Long? = null, val resolution: String? = null, val language: String? = null,
    val watchlist: Boolean = false,
    val webMirror: Int = 0,
    val presentation: TitlePresentation? = null,
    val showKey: String? = null, val genres: List<String> = emptyList(),
    val artist: String? = null, val album: String? = null,
) {
    val label get() = if (season != null) "$title  S$season·E$episode" else title
}
// Legacy hosts predate the Rust presentation decision.
internal fun Item.opensDetails() = type == "movie" && when (presentation?.action) {
    "details" -> true
    "play", "resume", "next" -> false
    else -> !nextUp && progress?.resumable != true
}

@Serializable data class Show(val key: String, val title: String, val poster: String? = null, val episodes: Int = 0, val seasons: Int = 0, val backdrop: String? = null, val year: Int? = null, val genres: List<String> = emptyList())
@Serializable data class Album(val key: String, val album: String, val artist: String, val tracks: Int = 0, val art: String? = null)
@Serializable data class ItemList(val items: List<Item> = emptyList())
@Serializable data class Season(val season: Int, val episodes: List<Item> = emptyList())
@Serializable data class Person(val name: String, val role: String = "", val photo: String? = null, val id: Int? = null)
@Serializable data class PersonShow(val key: String, val title: String, val poster: String? = null)
@Serializable data class PersonInfo(val name: String, val bio: String = "", val born: String? = null, val place: String? = null, val movies: List<Item> = emptyList(), val shows: List<PersonShow> = emptyList())
@Serializable data class Meta(val cast: List<Person> = emptyList(), val crew: List<Person> = emptyList(), val tagline: String? = null)
@Serializable data class SeriesTarget(val id: Int, val action: String)
@Serializable data class ShowDetail(val title: String, val overview: String? = null, val seasons: List<Season> = emptyList(), val meta: Meta? = null,
    val backdrop: String? = null, val poster: String? = null, val genres: List<String> = emptyList(), val target: SeriesTarget? = null, val vote: Int = 0)
@Serializable data class MediaVersion(val id: Int, val resolution: String? = null, val size: Long? = null)
@Serializable data class MovieDetail(val id: Int, val title: String, val year: Int? = null, val overview: String? = null, val backdrop: String? = null, val meta: Meta? = null, val similar: List<Item> = emptyList(),
    val versions: List<MediaVersion> = emptyList(), val genres: List<String> = emptyList(), val tagline: String? = null, val vote: Int = 0)
@Serializable data class Because(val because: String, val items: List<Item> = emptyList())
@Serializable data class Slot(val start: Long, val end: Long = 0, val stop: Long = 0, val title: String = "", val desc: String = "", val item: Item? = null)
@Serializable data class LibNow(val start: Long, val end: Long, val item: Item, val offset: Double = 0.0)
@Serializable data class LibChannel(val id: Int, val number: Int, val name: String, val now: LibNow, val slots: List<Slot> = emptyList())
@Serializable data class LiveChannel(val id: Int, val number: Int, val label: String = "", val name: String, val logo: String? = null, val group: String? = null, val slots: List<Slot> = emptyList(), val country: String? = null,
    val lang: String? = null, val publicUrl: String? = null, val available: Int = 1)
@Serializable data class NowPlaying(val title: String? = null)
/** A live channel as a playable Item (negative id = channel id). The lineup supplies whether it is radio. */
fun LiveChannel.asItem(radio: Boolean = false) = Item(id = -id, type = "live", title = name, art = logo, overview = if (radio) "radio" else null)
@Serializable data class MovieFacets(val genres: List<String> = emptyList(), val decades: List<Int> = emptyList())
@Serializable data class LiveGuide(val channels: List<LiveChannel> = emptyList(),
    val countries: List<String> = emptyList(), val langs: List<String> = emptyList(), val recent: List<Int> = emptyList(),
    val total: Int? = null, val groups: List<String> = emptyList(),
    @kotlinx.serialization.Transient val complete: Boolean = true)

private const val livePageSize = 300

internal data class LivePages(val channels: List<LiveChannel> = emptyList(), val nextOffset: Int? = 0) {
    fun append(page: LiveGuide): LivePages {
        val offset = nextOffset ?: return this
        val merged = (channels + page.channels).distinctBy { it.id }
        val next = offset + page.channels.size
        val more = page.channels.isNotEmpty() && if (page.total != null) next < page.total
            else page.channels.size >= livePageSize && merged.size > channels.size
        return LivePages(merged, next.takeIf { more })
    }
}
@Serializable data class Found(val items: List<Item> = emptyList(), val shows: List<Show> = emptyList())
@Serializable data class Me(
    val profileName: String = "Profile",
    val locked: Boolean = false,
    val adminPin: Boolean = false, // the admin profile's PIN, which does not make it locked
    val profile: Int = 0,
    val kind: String? = null,
    val profileKids: Boolean? = null,
) {
    val hasPin get() = locked || adminPin
}
// ponytail: HomeMedia's /api/me has no profileKids. Its profile 1 cannot be restricted; other profiles
// stay read-only until the server says whether they are for kids.
internal fun Me.withKnownKids() = if (profileKids == null && profile == 1) copy(profileKids = false) else this
@Serializable data class Account(val name: String, val token: String, val profile: Int? = null)
/** A profile this TV may switch to. The admin marks the TV as shared in the web app; [allowed] is false for a child without a PIN to enter. */
@Serializable data class SharedProfile(val id: Int, val name: String, val kids: Boolean = false, val locked: Boolean = false, val allowed: Boolean = true)
@Serializable data class SharedProfiles(val shared: Boolean = false, val profiles: List<SharedProfile> = emptyList())
/** One picture on the Who's watching screen: saved on this TV, offered by a shared TV's server, or both. */
data class ProfileTile(val name: String, val account: Account? = null, val offered: SharedProfile? = null)

/** Saved profiles first, each once, then the ones a shared TV has not opened yet. Accounts carry the profile they were last seen on. */
internal fun profileTiles(accounts: List<Account>, current: String, offered: List<SharedProfile>): List<ProfileTile> {
    val saved = accounts.filter { account ->
        account.profile == null || account == (accounts.firstOrNull { it.profile == account.profile && it.token == current }
            ?: accounts.first { it.profile == account.profile })
    }
    return saved.map { account -> offered.firstOrNull { it.id == account.profile }.let { ProfileTile(it?.name ?: account.name, account, it) } } +
        offered.filter { profile -> saved.none { it.profile == profile.id } }.map { ProfileTile(it.name, offered = it) }
}
@Serializable data class Pairing(val code: String, val pollSecret: String)
@Serializable data class Poll(val status: String, val token: String? = null)
@Serializable data class Track(val index: Int, val label: String = "", val lang: String? = null, val url: String? = null)
@Serializable data class Playback(
    val mode: String,
    val url: String,
    val sid: String? = null,
    val subtitles: List<Track> = emptyList(),
    val audio: List<Track> = emptyList(),
    val subtitleIndex: Int? = null,
    val audioIndex: Int? = null,
    val audioTracks: List<LiveTrack> = emptyList(),
    val subTracks: List<LiveTrack> = emptyList(),
    val bitmapSubtitles: List<Track> = emptyList(),
    val start: Double? = null,
    val server: Int? = null,
    val audioSel: Int? = null,
)
/** A live stream's own audio (SAP etc.) or picture-subtitle track, as listed by the transcoder. */
@Serializable data class LiveTrack(val index: Int, val lang: String? = null, val codec: String = "") { fun asTrack(n: Int, what: String) = Track(index, (lang?.uppercase() ?: "$what ${n + 1}") + " · $codec", lang) }

@Serializable data class Podcast(val id: Int, val title: String)
@Serializable data class PodEpisode(val id: Int, val title: String, val pos: Double? = null, val pdur: Double? = null, val src: String)
@Serializable data class PodcastDetail(val id: Int, val title: String, val episodes: List<PodEpisode> = emptyList())
@Serializable data class LibriBook(val title: String, val rss: String, val time: String = "", val author: String = "")
@Serializable data class Marker(val kind: String, val start: Double, val end: Double)
@Serializable data class Id(val id: Int)
@Serializable data class Game(val id: Int, val title: String, val system: String = "", val hasState: Boolean = false)
@Serializable data class ListRef(val id: Int, val name: String, val count: Int = 0)
@Serializable data class ListDetail(val id: Int, val name: String, val items: List<Item> = emptyList())

@Serializable data class BookItem(val id: Int, val title: String, val author: String? = null, val format: String = "", val cover: String? = null)
@Serializable data class BookDetail(val id: Int, val title: String, val format: String, val base: String = "", val spine: List<String> = emptyList(), val file: String? = null, val loc: String? = null)
@Serializable data class ComicItem(val id: Int, val title: String, val pages: Int = 0, val cover: String? = null)
@Serializable data class ComicDetail(val id: Int, val title: String, val pages: Int, val page: Int = 0, val base: String)
@Serializable data class PhotoAlbum(val album: String, val count: Int = 0, val cover: String)
@Serializable data class Photo(val id: Int, val full: String)

@Serializable data class Rec(val id: Int, val title: String, val channel: String? = null, val start: Long, val stop: Long, val status: String = "", val error: String? = null, val action: String? = null)
@Serializable data class RecList(val recordings: List<Rec> = emptyList())

@Serializable data class Chapter(val title: String = "", val start: Double, val end: Double)
@Serializable data class Trickplay(val status: String, val url: String? = null, val interval: Int = 10, val count: Int = 0, val cols: Int = 10, val w: Int = 160, val h: Int = 90)

/** Server address + device token live in SharedPreferences; the token is the only credential the TV ever holds. */
object Api {
    private val json = Json { ignoreUnknownKeys = true }
    private const val CAPS = """{"containers":["mp4","mkv","webm","ts"],"video":["h264","hevc","vp9","av1"],"audio":["aac","mp3","ac3","eac3","opus","flac"]}"""
    var base = ""
    var token = ""
    /** Other addresses of the same server (LAN, public name), tried in order when [base] stops answering. */
    var alt = listOf<String>()
    private var appCtx: Context? = null
    /** Set by the UI root: called when the server rejects the token. */
    var onSignedOut: (() -> Unit)? = null
    var onChangeServer: (() -> Unit)? = null // opens the pairing screen with the saved address so a stale one can be fixed

    /** One saved device token per profile, so switching is local. A profile with a PIN asks for it before switching to it (a lock for a shared TV, not isolation: the tokens are on the TV). */
    var accounts = listOf<Account>()

    private var registry: ServerRegistry? = null
    private val savedEndpoints get() = appCtx?.getSharedPreferences("tv-server-endpoints", Context.MODE_PRIVATE)

    fun load(c: Context) {
        appCtx = c.applicationContext
        val prefs = c.getSharedPreferences("hmp", 0)
        base = prefs.getString("base", "").orEmpty()
        token = prefs.getString("token", "").orEmpty()
        alt = prefs.getString("alt", "").orEmpty().split(' ').mapNotNull(::checkedOrigin)
        accounts = runCatching { json.decodeFromString<List<Account>>(prefs.getString("accounts", "[]") ?: "[]") }.getOrDefault(emptyList())
        registry = null
        val profiles = (accounts + listOfNotNull(token.takeIf(String::isNotBlank)?.let { Account("Profile", it) }))
            .distinctBy { it.token }.map { RegisteredProfile(it.name, UUID.randomUUID().toString(), it.token) }
        val selected = try {
            val sources = ServerRegistry(c)
            sources.migrate(base, profiles, profiles.firstOrNull { it.credential == token }?.id,
                org.json.JSONObject().put("base", base).put("token", token).put("alt", prefs.getString("alt", ""))
                    .put("accounts", prefs.getString("accounts", "[]")).toString())
            val legacy = sources.list().firstOrNull { !it.local && it.origin == checkedOrigin(base) }
            if (legacy != null && alt.isNotEmpty() && savedEndpoints?.contains(legacy.id) == false) {
                saveEndpoints(legacy.id, fallbacksAfterSwitch(legacy.origin, legacy.origin, emptyList(), alt))
            }
            val server = if (HostEntry.loopbackOrigin == null && sources.list().any { it.local }) sources.returnToClient()
                else sources.selected()
            registry = sources
            server
        } catch (e: Exception) {
            android.util.Log.w("Nerdflix", "Could not load the saved library registry (${e.javaClass.simpleName})")
            return
        }
        if (selected != null) select(selected)
        else { base = ""; token = ""; alt = emptyList(); accounts = emptyList() }
    }

    private fun select(server: RegisteredServer) {
        base = server.origin
        alt = if (server.local) emptyList() else savedEndpoints?.getString(server.id, "").orEmpty()
            .split(' ').mapNotNull(::checkedOrigin).filter { it != base }
        accounts = server.profiles.map { Account(it.label, it.credential, it.serverProfileId?.toIntOrNull()) }
        token = server.profiles.firstOrNull { it.id == server.selectedProfile }?.credential.orEmpty()
        if (token != unlocked) unlocked = ""
        if (needsPin()) appCtx?.let(::close)
    }

    /** The sign-in someone may use without entering its PIN again: the one last opened with it, until the app is opened anew. */
    var unlocked = ""
    private var leftAt = 0L
    fun left() { leftAt = android.os.SystemClock.elapsedRealtime() }
    /** True after five minutes away from the app: someone else may be holding the remote, so entered PINs no longer count. */
    fun awayTooLong(): Boolean {
        val expired = leftAt > 0 && android.os.SystemClock.elapsedRealtime() - leftAt > 5 * 60_000L
        leftAt = 0
        if (expired) unlocked = ""
        return expired
    }
    // Kept on the TV, so a profile with a PIN stays closed from the start and while the server is off. Hosting on this TV has its own check.
    private val pinned get() = appCtx?.getSharedPreferences("hmp", 0)
    private fun pinKey() = selectedServer()?.takeUnless(RegisteredServer::local)?.let { server -> server.selectedProfile?.let { "${server.id}/$it" } }
    /** Servers on this TV where a child was the last one watching. */
    private fun childServers() = pinned?.getStringSet("child_servers", null).orEmpty()
    fun needsPin() = token.isNotEmpty() && token != unlocked && pinKey() in pinned?.getStringSet("pinned", null).orEmpty()

    /** Remembers whether the open profile has a PIN. False when it has one that was not entered. */
    fun admit(hasPin: Boolean, child: Boolean): Boolean {
        selectedServer()?.id?.let { server ->
            val children = childServers()
            if (server in children != child) pinned?.edit()?.putStringSet("child_servers", if (child) children + server else children - server)?.apply()
        }
        val key = pinKey() ?: return true
        val known = pinned?.getStringSet("pinned", null).orEmpty()
        if (key in known != hasPin) pinned?.edit()?.putStringSet("pinned", if (hasPin) known + key else known - key)?.apply()
        return !needsPin()
    }

    /** Leaves no profile open and keeps them all saved: one has to be picked, with its PIN. */
    fun close(c: Context) { token = ""; unlocked = ""; save(c) }

    internal fun servers() = registry?.available().orEmpty()
    internal fun savedLibrariesAvailable() = registry != null
    internal fun selectServer(id: String): Boolean {
        val server = registry?.choose(id) ?: return false
        select(server)
        return true
    }

    internal fun selectedServer() = registry?.selected()
    internal fun renameServer(id: String, label: String) = registry?.rename(id, label) == true
    internal fun forgetServer(id: String) {
        val sources = registry ?: return
        val current = sources.current == id
        sources.forget(id)
        savedEndpoints?.edit()?.remove(id)?.apply()
        appCtx?.let { OfflineLiveChannels.forget(it, id) }
        if (current) {
            val replacement = sources.selected()
            if (replacement != null) select(replacement)
            else { base = ""; token = ""; alt = emptyList(); accounts = emptyList() }
        }
    }

    internal fun hasLocalServer() = registry?.list()?.any { it.local } == true

    internal fun returnToClient() {
        registry?.list()?.filter { it.local }?.forEach { server ->
            appCtx?.let { OfflineLiveChannels.forget(it, server.id) }
        }
        val replacement = registry?.returnToClient()
        if (replacement != null) select(replacement)
        else { base = ""; token = ""; alt = emptyList(); accounts = emptyList() }
    }

    internal fun confirmCombinedProfile(session: SourceConnection, profileId: String?): Boolean {
        if (profileId == null || (profileId.toLongOrNull() ?: 0) <= 0) return false
        return registry?.confirmProfile(session, profileId) ?: (session.owner.profileId == profileId)
    }

    fun enterLocal(address: String, device: String, hostId: String): Boolean {
        val local = registry?.enterLocal(address, hostId, device) ?: return false
        select(local)
        return true
    }

    internal fun adoptPairing(address: String, device: String) {
        val sources = registry
        if (sources != null) {
            val selected = sources.ensureRemote(address) ?: throw IllegalArgumentException("Invalid server address")
            select(selected)
        } else if (base != address) {
            base = address
            alt = emptyList()
            accounts = emptyList()
        }
        token = device
    }

    fun save(c: Context) {
        val sources = registry
        if (sources != null) {
            val selected = sources.selected() ?: return
            val profiles = accounts.map { account ->
                selected.profiles.firstOrNull { it.credential == account.token }
                    ?.let { it.copy(label = account.name, serverProfileId = account.profile?.toString() ?: it.serverProfileId) }
                    ?: RegisteredProfile(account.name, UUID.randomUUID().toString(), account.token, account.profile?.toString())
            }
            sources.update(selected.copy(profiles = profiles,
                selectedProfile = profiles.firstOrNull { it.credential == token }?.id))
            return
        }
        c.getSharedPreferences("hmp", 0).edit().putString("base", base).putString("token", token)
            .putString("alt", alt.joinToString(" ")).putString("accounts", json.encodeToString(accounts)).apply()
    }

    /** Leaves no profile open, even after a restart: the next one is picked, with its PIN. */
    fun signOut(c: Context) {
        if (token.isEmpty()) return
        OfflineLiveChannels.clear(c, playbackOwner())
        accounts = accounts.filter { it.token != token }
        token = ""
        save(c)
    }
    fun switchTo(c: Context, a: Account) { token = a.token; save(c) }
    suspend fun remember(c: Context) {
        val me = runCatching { me() }.getOrNull()
        val name = me?.profileName ?: "Profile"
        val profile = me?.profile?.takeIf { it > 0 }
        accounts = accounts.filter {
            it.token != token && (registry != null || it.name != name) && (profile == null || it.profile != profile)
        } + Account(name, token, profile)
        save(c)
        refreshEndpoints()
    }

    fun normalise(raw: String): String {
        val s = raw.trim().trimEnd('/')
        return if (s.startsWith("http://") || s.startsWith("https://")) s else "http://$s"
    }

    fun image(path: String?, size: String = "w342") = path?.let { "$base/api/img/$size/${it.trimStart('/')}" }
    internal fun image(item: Item): String? =
        if (item.source == null) image(item.poster) else playbackOwner(item).image(item.poster)
    fun absolute(url: String) = if (url.startsWith("/")) base + url else url

    /** Remember alternate addresses for the selected client without changing its paired origin. */
    private fun saveEndpoints(id: String, addresses: List<String>) {
        savedEndpoints?.edit()?.putString(id, addresses.joinToString(" "))?.apply()
    }

    private fun persistEndpoints(server: RegisteredServer?) {
        if (server != null) {
            saveEndpoints(server.id, fallbacksAfterSwitch(base, server.origin, alt))
        } else {
            appCtx?.let { save(it) }
        }
    }

    private suspend fun failover(origin: String, server: RegisteredServer?, credential: String) {
        val addresses = alt
        if (server?.local == true || addresses.isEmpty()) return
        val reachable = withContext(Dispatchers.IO) {
            addresses.firstOrNull { address ->
                runCatching {
                    val c = URL("$address/api/health").openConnection() as HttpURLConnection
                    try {
                        c.instanceFollowRedirects = false
                        c.connectTimeout = 2500
                        c.readTimeout = 2500
                        c.responseCode == 200
                    } finally { c.disconnect() }
                }.getOrDefault(false)
            }
        } ?: return
        val selected = selectedServer()
        if (base != origin || token != credential || selected?.id != server?.id ||
            selected?.selectedProfile != server?.selectedProfile) return
        alt = fallbacksAfterSwitch(origin, reachable, addresses)
        base = reachable
        persistEndpoints(server)
    }

    /** Learns the server's other addresses (needs a token). Quietly does nothing when offline or the server predates /api/endpoints. */
    suspend fun refreshEndpoints() {
        val server = selectedServer()
        val credential = token
        if (server?.local == true || credential.isBlank()) return
        runCatching {
            val j = json.parseToJsonElement(call("GET", "/api/endpoints")).jsonObject
            val known = listOf("lan", "direct").mapNotNull { (j[it] as? JsonPrimitive)?.contentOrNull?.let(::checkedOrigin) }
            if (token == credential && selectedServer()?.id == server?.id) {
                alt = fallbacksAfterSwitch(base, base, alt, known)
                persistEndpoints(server)
            }
        }
    }

    private suspend fun call(method: String, path: String, body: String? = null, tok: String = token): String {
        val origin = base
        val server = selectedServer()
        val credential = token
        return try { callOnce(method, path, body, tok, origin) } catch (error: java.io.IOException) {
            if (base == origin) failover(origin, server, credential)
            val selected = selectedServer()
            val currentOrigin = base
            if (currentOrigin == origin || token != credential || selected?.id != server?.id ||
                selected?.selectedProfile != server?.selectedProfile) throw error
            callOnce(method, path, body, tok, currentOrigin)
        }
    }

    private suspend fun callOnce(method: String, path: String, body: String? = null, tok: String = token, origin: String = base, readTimeout: Int = 20_000): String = withContext(Dispatchers.IO) {
        val c = URL(origin + path).openConnection() as HttpURLConnection
        try {
            if (registry != null) c.instanceFollowRedirects = false
            c.requestMethod = method; c.connectTimeout = 8000; c.readTimeout = readTimeout
            if (tok.isNotEmpty()) c.setRequestProperty("Authorization", "Bearer $tok")
            if (body != null) { c.doOutput = true; c.setRequestProperty("Content-Type", "application/json"); c.outputStream.use { it.write(body.toByteArray()) } }
            if (c.responseCode == 401) throw Unauthorized()
            if (c.responseCode !in 200..299) throw IllegalStateException("HTTP ${c.responseCode}")
            c.inputStream.bufferedReader().readText()
        } finally { c.disconnect() }
    }

    class Unauthorized : Exception("unauthorized")

    /** For large replies. The caller's thread is usually the one that draws the screen. */
    private suspend inline fun <reified T> decode(text: String): T = withContext(Dispatchers.Default) { json.decodeFromString<T>(text) }

    // A newly selected server is unpaired. Don't send a saved bearer or fail over to another server.
    suspend fun startPairing(origin: String, name: String) = json.decodeFromString<Pairing>(
        callOnce("POST", "/api/pair/start", buildJsonObject { put("name", name) }.toString(), tok = "", origin = origin))
    suspend fun poll(origin: String, p: Pairing) = json.decodeFromString<Poll>(
        callOnce("POST", "/api/pair/poll", json.encodeToString(p), tok = "", origin = origin))
    /** Per-profile PIN (set in the web app): asked before switching to a saved profile that has one. Checked with that profile's own token.
     *  Null when the server didn't say: don't open the profile. A sign-in the server no longer accepts has nothing left to guard. */
    suspend fun lockedFor(a: Account): Boolean? = try {
        val me = json.decodeFromString<Me>(call("GET", "/api/me", tok = a.token))
        me.hasPin
    } catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (_: Unauthorized) { false } catch (_: Exception) { null }
    suspend fun verifyPin(a: Account, pin: String) = runCatching { call("POST", "/api/profile/pin/verify", """{"pin":"$pin"}""", a.token) }.isSuccess
    /** The profiles for the picker. Null when the server cannot be asked, or this TV is not shared: the saved ones are all there is. */
    internal suspend fun sharedTiles(): List<ProfileTile>? {
        val saved = accounts
        val current = token
        val offered = runCatching { json.decodeFromString<SharedProfiles>(call("GET", "/api/profile/switch", tok = sharedToken())) }.getOrNull()
            ?.takeIf { it.shared } ?: return null
        // The admin can move a device to another profile, so ask rather than trust what was saved.
        val seen = coroutineScope {
            saved.map { account ->
                async {
                    val profile = runCatching { json.decodeFromString<Me>(call("GET", "/api/me", tok = account.token)).profile }.getOrNull()
                    account.copy(profile = profile?.takeIf { it > 0 } ?: account.profile)
                }
            }.awaitAll()
        }
        // Signing out does not get a child past the server's rule for Kids profiles.
        val child = current.isEmpty() && selectedServer()?.id in childServers()
        return profileTiles(seen, current, if (child) offered.profiles.map { it.copy(allowed = it.kids || it.locked) } else offered.profiles)
    }

    /** After signing out no profile is open, so any saved one speaks for the shared TV. */
    private fun sharedToken() = token.ifEmpty { accounts.firstOrNull()?.token.orEmpty() }

    /** Signs this shared TV in to a profile it has not opened before. False when the server refuses, for example for a wrong PIN. */
    internal suspend fun openProfile(c: Context, profile: SharedProfile, pin: String? = null): Boolean {
        val credential = token
        val server = selectedServer()?.id
        val body = buildJsonObject { put("id", profile.id); if (pin != null) put("pin", pin) }.toString()
        val opened = runCatching { json.decodeFromString<Opened>(call("POST", "/api/profile/switch", body, sharedToken())).token }.getOrNull() ?: return false
        if (token != credential || selectedServer()?.id != server) return false
        accounts = accounts.filter { it.profile != profile.id } + Account(profile.name, opened, profile.id)
        token = opened
        unlocked = opened
        save(c)
        return true
    }
    @Serializable private data class Opened(val token: String)
    suspend fun me() = json.decodeFromString<Me>(call("GET", "/api/me"))
    private val legacyLayout by lazy {
        val resource = checkNotNull(Api::class.java.getResourceAsStream("/home.json"))
        json.decodeFromString<List<HomeSection>>(resource.bufferedReader().use { it.readText() })
    }

    internal suspend fun home(owner: PlaybackOwner): Home {
        val reply = browse(owner, "/api/home")
        val (data, layout) = withContext(Dispatchers.Default) {
            val data = json.parseToJsonElement(reply).jsonObject
            data to homeLayout(json, data, legacyLayout)
        }
        val collections = if (layout.none { it.source == "collections" }) emptyList() else try {
            decode<List<ListDetail>>(browse(owner, "/api/collections"))
        } catch (e: kotlinx.coroutines.CancellationException) { throw e }
          catch (e: Unauthorized) { throw e }
          catch (_: Exception) { emptyList() }
        return withContext(Dispatchers.Default) {
            val home = decodeHome(json, data, layout, collections)
            home.copy(rows = home.rows.map { row -> row.copy(items = row.items.map(owner::item)) }, lead = home.lead.map(owner::item))
        }
    }
    private fun enc(s: String) = java.net.URLEncoder.encode(s, "UTF-8").replace("+", "%20")
    internal suspend fun dismissHistory(owner: PlaybackOwner, id: Int) {
        playbackCall(owner, "DELETE", "/api/history/$id")
    }
    internal suspend fun dismissContinue(owner: PlaybackOwner, extra: ContinueExtra) {
        playbackCall(owner, "DELETE", "/api/continue/" + extra.key)
    }
    /** [query] is the extra filter part, e.g. "&genre=Drama&sort=newest". */
    suspend fun movies(query: String = "&sort=az"): List<Item> {
        val owner = mediaOwner("movies", "")
        return decode<ItemList>(browse(owner, "/api/movies?" + query.removePrefix("&"))).items.map(owner::item)
    }
    internal suspend fun movieFacets() = json.decodeFromString<MovieFacets>(browse(mediaOwner("movies", ""), "/api/movies/facets"))
    /** Music videos ("music") or home videos ("home"). */
    suspend fun sideVideos(kind: String) = items("/api/videos/$kind")
    internal suspend fun inWatchlist(owner: PlaybackOwner, id: Int) =
        json.decodeFromString<List<Item>>(playbackCall(owner, "GET", "/api/watchlist")).any { it.id == id }
    internal suspend fun setWatchlist(owner: PlaybackOwner, id: Int, on: Boolean) {
        playbackCall(owner, if (on) "PUT" else "DELETE", "/api/watchlist/$id")
    }
    suspend fun items(path: String): List<Item> {
        val owner = mediaOwner("library", "")
        return decode<List<Item>>(browse(owner, path)).map(owner::item)
    }
    suspend fun shows() = decode<List<Show>>(call("GET", "/api/shows"))
    suspend fun albums() = decode<List<Album>>(call("GET", "/api/music/albums"))
    suspend fun albumTracks(key: String) = items("/api/music/albums/" + enc(key))
    suspend fun person(name: String, id: Int?) = json.decodeFromString<PersonInfo>(call("GET", "/api/people?name=" + enc(name) + (id?.let { "&id=$it" } ?: "")))
    internal suspend fun movie(id: Int, owner: PlaybackOwner? = null) =
        decode<MovieDetail>(mediaCall(owner, "GET", "/api/media/$id"))
    suspend fun show(key: String) = decode<ShowDetail>(call("GET", "/api/shows/" + java.net.URLEncoder.encode(key, "UTF-8").replace("+", "%20")))
    private fun atQ(at: Long?) = at?.let { "&at=$it" } ?: ""
    internal suspend fun libraryGuide(at: Long?, owner: PlaybackOwner) =
        decode<List<LibChannel>>(mediaCall(owner, "GET", "/api/tv/guide?hours=3" + atQ(at)))
    internal suspend fun liveGuide(at: Long? = null, radio: String = "no", owner: PlaybackOwner? = null): List<LiveChannel> =
        liveNavigation(at, radio, owner).channels

    internal suspend fun liveNavigation(at: Long? = null, radio: String = "no", owner: PlaybackOwner? = null,
        onFirstPage: (LiveGuide) -> Unit = {}): LiveGuide {
        val session = owner ?: playbackOwner()
        val guideTime = at ?: System.currentTimeMillis()
        val initial = try {
            liveLineup(guideTime, radio, session, guideFirst = false)
        } catch (error: java.io.IOException) {
            if (!offlineLiveFailure(error)) throw error
            return offlineLineup(session, radio) ?: throw error
        }
        var pages = LivePages().append(initial)
        val order = compareBy<LiveChannel>({ it.number }, { it.id })
        onFirstPage(initial.copy(channels = pages.channels.sortedWith(order)))
        while (true) {
            val offset = pages.nextOffset ?: break
            try {
                pages = pages.append(liveLineup(guideTime, radio, session, offset = offset, guideFirst = false))
            } catch (error: java.io.IOException) {
                if (!offlineLiveFailure(error)) throw error
                break
            }
        }
        return initial.copy(channels = pages.channels.sortedWith(order), complete = pages.nextOffset == null)
    }

    private fun ownsOfflineLineup(owner: PlaybackOwner): Boolean {
        if (owner.credential.isBlank()) return false
        val route = owner.connection ?: return owner.credential == token && base in owner.origins
        val server = registry?.list()?.firstOrNull { it.id == route.owner.serverId } ?: return false
        val knownOrigin = route.origin == server.origin || savedEndpoints?.getString(server.id, "").orEmpty().split(' ')
            .any { checkedOrigin(it) == route.origin }
        return knownOrigin && server.profiles.any { it.id == route.owner.profileId && route.matchesCredential(it.credential) }
    }

    internal fun offlineLineup(owner: PlaybackOwner, radio: String = "no", language: String = "", country: String = "") =
        appCtx?.takeIf { ownsOfflineLineup(owner) }?.let { OfflineLiveChannels.load(it, owner, radio, language, country) }

    internal fun offlineStream(owner: PlaybackOwner, radio: Boolean, channelId: Int) =
        appCtx?.takeIf { ownsOfflineLineup(owner) }?.let { OfflineLiveChannels.stream(it, owner, if (radio) "only" else "no", channelId) }

    private fun invalidateOfflineLineup(owner: PlaybackOwner, error: Exception) {
        if (error is Unauthorized || error.message in setOf("HTTP 401", "HTTP 403", "HTTP 404", "HTTP 410")) {
            appCtx?.let { OfflineLiveChannels.clear(it, owner) }
        }
    }

    // A sign-out can clear the saved channels while this writes, so check again afterwards.
    private suspend fun saveOfflineLineup(context: Context, owner: PlaybackOwner, radio: String, language: String, country: String, guide: LiveGuide) =
        withContext(NonCancellable) {
            withContext(Dispatchers.IO) { OfflineLiveChannels.save(context, owner, radio, language, country, guide) }
            if (!ownsOfflineLineup(owner)) withContext(Dispatchers.IO) { OfflineLiveChannels.clear(context, owner) }
        }

    internal suspend fun liveLineup(at: Long? = null, radio: String = "no", owner: PlaybackOwner? = null,
        language: String = "", country: String = "", offset: Int = 0, group: String = "", ids: List<Int> = emptyList(),
        guideFirst: Boolean = true): LiveGuide {
        val extra = (if (language.isNotEmpty()) "&lang=" + enc(language) else "") +
            (if (country.isNotEmpty()) "&country=" + enc(country) else "") +
            (if (group.isNotEmpty()) "&group=" + enc(group) else "") +
            (if (ids.isNotEmpty()) "&ids=" + enc(ids.joinToString(",")) else "")
        val session = owner ?: playbackOwner()
        val guide = try {
            decode<LiveGuide>(
                mediaCall(session, "GET", "/api/live/guide?hours=3&limit=$livePageSize&offset=$offset&radio=$radio" + (if (radio == "no" && guideFirst) "&guide=first" else "") + atQ(at) + extra)
            )
        } catch (error: Exception) {
            invalidateOfflineLineup(session, error)
            throw error
        }
        val context = appCtx
        if (offset == 0 && ids.isEmpty() && group.isEmpty() && context != null && ownsOfflineLineup(session)) {
            if (guide.channels.none { it.publicUrl != null }) {
                saveOfflineLineup(context, session, radio, language, country, guide)
            } else {
                val viewer = try {
                    json.parseToJsonElement(playbackCall(session, "GET", "/api/me")).jsonObject
                } catch (error: kotlinx.coroutines.CancellationException) {
                    throw error
                } catch (error: Exception) {
                    invalidateOfflineLineup(session, error)
                    null
                }
                if (viewer != null && viewer["locked"]?.jsonPrimitive?.booleanOrNull == false &&
                    json.decodeFromJsonElement<Me>(viewer).withKnownKids().let { it.profileKids == false && !it.hasPin } && ownsOfflineLineup(session)) {
                    saveOfflineLineup(context, session, radio, language, country, guide)
                } else if (viewer != null) {
                    OfflineLiveChannels.clear(context, session)
                }
            }
        }
        return guide
    }
    /** Favourite channel keys for the current profile, stored on the server (t<id> live, l<id> library; same keys as the web app). */
    internal suspend fun favs(owner: PlaybackOwner? = null) =
        json.decodeFromString<List<String>>(mediaCall(owner, "GET", "/api/tv/favs"))
    internal suspend fun saveFavs(keys: Collection<String>, owner: PlaybackOwner? = null) {
        mediaCall(owner, "PUT", "/api/tv/favs", json.encodeToString(keys.toList()))
    }
    internal suspend fun nowPlaying(channel: Int, owner: PlaybackOwner? = null) =
        json.decodeFromString<NowPlaying>(mediaCall(owner, "GET", "/api/live/channels/$channel/nowplaying")).title
    internal suspend fun livePlayback(channel: Int, replace: String? = null, audio: Int? = null, sub: Int? = null, direct: Boolean = false, owner: PlaybackOwner? = null, preview: Boolean = false): Playback {
        val body = buildJsonObject {
            put("transport", "mpegts")
            replace?.let { put("replace", it) }
            audio?.let { put("audio", it) }
            sub?.let { put("sub", it) }
            if (direct) put("direct", true)
            if (preview) put("preview", true)
        }
        val session = owner ?: playbackOwner()
        return try {
            json.decodeFromString(mediaCall(session, "POST", "/api/live/channels/$channel/playback", body.toString()))
        } catch (error: Exception) {
            invalidateOfflineLineup(session, error)
            throw error
        }
    }
    internal suspend fun navigation(owner: PlaybackOwner): MenuProfile =
        json.decodeFromString(mediaCall(owner, "GET", "/api/profile/navigation"))

    internal suspend fun saveNavigation(owner: PlaybackOwner, layout: MenuLayout?): MenuProfile =
        json.decodeFromString(mediaCall(owner, "PUT", "/api/profile/navigation", json.encodeToString(layout)))

    internal suspend fun profileLook(owner: PlaybackOwner): TvLook =
        json.decodeFromString(mediaCall(owner, "GET", "/api/profile/look"))

    internal suspend fun saveLook(owner: PlaybackOwner, field: String, value: JsonPrimitive): TvLook =
        json.decodeFromString(mediaCall(owner, "PUT", "/api/profile/look", buildJsonObject { put(field, value) }.toString()))

    internal suspend fun profileViewer(owner: PlaybackOwner): Me =
        json.decodeFromString<Me>(mediaCall(owner, "GET", "/api/me")).withKnownKids()

    internal suspend fun saveAvatar(owner: PlaybackOwner, profile: Int, avatar: String) =
        mediaCall(owner, "PUT", "/api/profiles/$profile", buildJsonObject { put("avatar", avatar) }.toString())

    internal suspend fun contentLanguages(owner: PlaybackOwner): TvLanguages =
        json.decodeFromString(mediaCall(owner, "GET", "/api/profile/langs"))

    internal suspend fun saveContentLanguages(owner: PlaybackOwner, codes: List<String>): TvLanguages =
        json.decodeFromString<TvLanguages>(mediaCall(owner, "PUT", "/api/profile/langs", json.encodeToString(TvLanguages(codes))))
            .also { appCtx?.let { context -> OfflineLiveChannels.clear(context, owner) } }

    internal suspend fun bookmarks(owner: PlaybackOwner): List<TvBookmark> =
        json.decodeFromString(mediaCall(owner, "GET", "/api/profile/bookmarks"))

    internal suspend fun saveBookmarks(owner: PlaybackOwner, marks: List<TvBookmark>) =
        mediaCall(owner, "PUT", "/api/profile/bookmarks", json.encodeToString(marks))

    internal suspend fun discoverConnect(owner: PlaybackOwner, companion: Boolean): List<TvConnectDevice> {
        val path = if (companion) "/api/connect/devices" else "/api/connect/discover"
        val reply = if (companion) playbackCall(owner, "GET", path)
            else playbackCall(owner, "POST", path, "{}", timeoutMs = 15_000)
        return json.decodeFromString<TvConnectDevices>(reply).devices
            .filter { "play" in it.capabilities && if (companion) it.kind == "roku" else it.kind in setOf("dlna", "airplay", "roku") }
            .map { it.copy(companion = companion) }
    }

    internal suspend fun sendConnect(
        owner: PlaybackOwner, device: TvConnectDevice, action: String, media: ConnectMedia? = null, value: Double? = null,
    ) {
        val body = buildJsonObject {
            put("target", device.id)
            put("action", action)
            media?.let { put("media", json.encodeToJsonElement(ConnectMedia.serializer(), it)) }
            value?.let { put("value", it) }
        }.toString()
        if (!device.companion) {
            val reply = playbackCall(owner, "POST", "/api/connect/control", body, timeoutMs = 20_000)
            check(json.decodeFromString<TvConnectResult>(reply).ok) { "TV did not accept the command." }
            return
        }
        val reply = playbackCall(owner, "POST", "/api/connect/send", body)
        val id = java.net.URLEncoder.encode(json.decodeFromString<TvConnectReceipt>(reply).id, "UTF-8")
        repeat(32) {
            kotlinx.coroutines.delay(500)
            val status = playbackCall(owner, "GET", "/api/connect/status?id=$id")
            when (json.decodeFromString<TvConnectStatus>(status).status) {
                "accepted" -> return
                "failed" -> error("The Roku app rejected the command.")
                "expired" -> error("The Roku app did not receive the command.")
            }
        }
        error("The Roku app did not confirm the command.")
    }

    internal suspend fun connectPoll(owner: PlaybackOwner, poll: ConnectPoll): ConnectResponse =
        json.decodeFromString(playbackCall(owner, "POST", "/api/connect/poll", json.encodeToString(poll)))

    internal suspend fun connectItem(owner: PlaybackOwner, media: ConnectMedia): Item? {
        if (media.id <= 0 || !media.start.isFinite() || media.start < 0.0) return null
        val item = when (media.kind) {
            "media" -> json.decodeFromString<Item>(mediaCall(owner, "GET", "/api/media/${media.id}"))
            "web" -> {
                val doc = webDoc(owner, "w${media.id}")
                if (!doc.canPlay || doc.servers.isEmpty()) return null
                Item(media.id, "web", doc.title)
            }
            "live" -> (liveLineup(owner = owner, ids = listOf(media.id), guideFirst = false).channels
                .firstOrNull { it.id == media.id }?.asItem()
                ?: liveLineup(radio = "only", owner = owner, ids = listOf(media.id)).channels
                    .firstOrNull { it.id == media.id }?.asItem(radio = true))
                ?: return null
            else -> return null
        }
        if (item.id != media.id && media.kind != "live") return null
        return owner.item(item.copy(progress = Progress(pos = media.start, resumable = media.start > 0)))
    }

    internal suspend fun suppliedUrl(owner: PlaybackOwner): String? =
        json.decodeFromString<TvOpen>(mediaCall(owner, "GET", "/api/profile/tv-open")).url

    internal suspend fun webSources(owner: PlaybackOwner): List<WebSource> =
        json.decodeFromString(browse(owner, "/api/web/sources"))

    internal suspend fun webKinds(owner: PlaybackOwner, source: Int): List<String> =
        json.decodeFromString(browse(owner, "/api/web/sources/$source/kinds"))

    internal suspend fun webItems(owner: PlaybackOwner, source: Int, category: String, page: Int, all: Boolean): List<WebCard> =
        json.decodeFromString(browse(owner, "/api/web/sources/$source/items?page=$page&cat=" + enc(category) + if (all) "&all=1" else ""))

    internal suspend fun webSearch(owner: PlaybackOwner, term: String, all: Boolean): List<WebCard> =
        json.decodeFromString(browse(owner, "/api/web/search?q=" + enc(term) + if (all) "&all=1" else ""))

    internal suspend fun webDoc(owner: PlaybackOwner, id: String): WebDoc =
        json.decodeFromString(browse(owner, "/api/web/" + enc(id)))

    internal suspend fun webPlayback(owner: PlaybackOwner, id: Int, mirror: Int, start: Double, old: String?, audio: Int?): Playback {
        val request = buildJsonObject {
            put("server", mirror)
            put("start", start)
            old?.let { put("replace", it) }
            audio?.let { put("audio", it) }
        }
        val result = json.decodeFromString<Playback>(playbackCall(owner, "POST", "/api/web/w$id/playback", request.toString(), 160_000))
        return result.copy(audio = result.audioTracks.mapIndexed { index, track -> track.asTrack(index, "Audio") }, audioIndex = result.audioSel)
    }

    suspend fun search(q: String): Found {
        val owner = mediaOwner("search", "")
        val found = decode<Found>(browse(owner, "/api/search?q=" + enc(q)))
        return found.copy(items = found.items.map(owner::item))
    }
    internal suspend fun playback(id: Int, start: Double, audioIndex: Int? = null, force: Boolean = false, burnSub: Int? = null, owner: PlaybackOwner? = null): Playback {
        val request = buildJsonObject {
            put("caps", json.parseToJsonElement(CAPS))
            put("start", start)
            audioIndex?.let { put("audioIndex", it) }
            if (force) put("forceTranscode", true)
            burnSub?.let { put("burnSub", it) }
        }
        return json.decodeFromString(if (owner == null) call("POST", "/api/media/$id/playback", request.toString())
            else playbackCall(owner, "POST", "/api/media/$id/playback", request.toString(), timeoutMs = 40_000))
    }
    internal suspend fun castPlayback(owner: PlaybackOwner, id: Int, start: Double) =
        json.decodeFromString<Playback>(playbackCall(owner, "POST", "/api/media/$id/playback", """{"cast":true,"start":$start}"""))
    internal class PlaybackOwner(
        val credential: String,
        val origins: List<String>,
        connection: SourceConnection?,
        internal val canFailOver: Boolean = false,
    ) {
        internal var connection = connection
            private set

        internal fun useOrigin(origin: String) {
            connection = connection?.let { SourceConnection(it.owner, origin, it.credential) }
        }

        fun absolute(url: String): String =
            connection?.url(url)?.toString() ?: if (url.startsWith("/")) origins.firstOrNull().orEmpty() + url else url

        fun image(path: String?, size: String = "w342"): String? = path?.let { absolute("/api/img/$size/" + it.trimStart('/')) }
        fun forMedia(kind: String, id: String): PlaybackOwner =
            connection?.let { PlaybackOwner(credential, origins, it.forMedia(kind, id)) } ?: this
        fun item(item: Item): Item = connection?.let { item.copy(source = it.forMedia(item.type, item.id.toString())) } ?: item
    }

    internal fun pin(item: Item): Item = if (item.source == null) playbackOwner(item).item(item) else item

    private suspend fun browse(owner: PlaybackOwner, path: String): String {
        if (owner.connection != null) return playbackCall(owner, "GET", path, timeoutMs = 20_000)
        return if (owner.credential == token && base in owner.origins) call("GET", path)
            else playbackCall(owner, "GET", path)
    }

    private suspend fun mediaCall(owner: PlaybackOwner?, method: String, path: String, body: String? = null) =
        if (owner == null) call(method, path, body) else playbackCall(owner, method, path, body)

    internal fun playbackOwner(item: Item? = null): PlaybackOwner =
        mediaOwner(item?.type ?: "media", item?.id?.toString().orEmpty(), item?.source)

    internal fun mediaOwner(kind: String, mediaId: String, source: SourceConnection? = null): PlaybackOwner {
        val selected = registry?.selected()
        val id = selected?.selectedProfile
        val route = source ?: if (selected != null && id != null)
            SourceConnection(MediaOwner(selected.id, id, kind, mediaId), base, token)
            else null
        return if (route == null) PlaybackOwner(token, (listOf(base) + alt).filter { it.isNotBlank() }.distinct(), null)
            else PlaybackOwner(route.credential, listOf(route.origin), route, canFailOver = source == null && selected?.local == false)
    }

    private suspend fun playbackCall(owner: PlaybackOwner, method: String, path: String, body: String? = null, timeoutMs: Int = 8000): String {
        val connection = owner.connection
        if (connection != null) {
            fun matchesCurrentProfile(server: RegisteredServer?): Boolean =
                server != null && server.id == connection.owner.serverId && server.selectedProfile == connection.owner.profileId &&
                    connection.matchesCredential(token)

            suspend fun request(route: SourceConnection): String = withContext(Dispatchers.IO) {
                try { route.request(method, path, body, timeoutMs) }
                catch (e: java.io.IOException) {
                    if (e.message == "HTTP 401" && matchesCurrentProfile(selectedServer())) throw Unauthorized()
                    throw e
                }
            }
            return try { request(connection) }
            catch (e: java.io.IOException) {
                val selected = selectedServer()
                if (!owner.canFailOver || method != "GET" || e.message?.startsWith("HTTP ") == true ||
                    !matchesCurrentProfile(selected)) throw e
                if (base == connection.origin) failover(connection.origin, selected, owner.credential)
                val origin = base
                if (origin == connection.origin || !matchesCurrentProfile(selectedServer())) throw e
                owner.useOrigin(origin)
                request(checkNotNull(owner.connection))
            }
        }
        // Progress and teardown can outlive a profile switch. Use only the session's own connection.
        val preferred = base.takeIf { token == owner.credential && it in owner.origins }
        val origins = listOfNotNull(preferred) + owner.origins.filterNot { it == preferred }
        var failure: java.io.IOException? = null
        for (origin in origins) {
            try {
                return callOnce(method, path, body, owner.credential, origin, maxOf(20_000, timeoutMs))
            } catch (e: java.io.IOException) {
                failure = e
            }
        }
        throw failure ?: java.io.IOException("No playback server")
    }

    /** Returns why playback has to stop, when the profile's time is up. */
    internal suspend fun saveProgress(owner: PlaybackOwner, id: Int, pos: Double, duration: Double): String? {
        val reply = playbackCall(owner, "PUT", "/api/media/$id/progress", """{"pos":$pos,"duration":$duration}""")
        return runCatching { (json.parseToJsonElement(reply).jsonObject["stop"] as? JsonPrimitive)?.contentOrNull }.getOrNull()
    }
    internal suspend fun setWatched(owner: PlaybackOwner, id: Int, on: Boolean) {
        playbackCall(owner, "POST", "/api/media/$id/watched", """{"watched":$on}""")
    }
    /** 1 likes, -1 dislikes, 0 removes the vote. A vote on an episode counts for its show. */
    internal suspend fun vote(owner: PlaybackOwner, id: Int, vote: Int) {
        playbackCall(owner, "PUT", "/api/media/$id/rating", """{"vote":$vote}""")
    }
    /** A title to play from where this profile left it. */
    internal suspend fun resumeItem(owner: PlaybackOwner, id: Int): Item =
        owner.item(json.decodeFromString<Item>(mediaCall(owner, "GET", "/api/media/$id")))
    internal suspend fun stopSession(owner: PlaybackOwner, sid: String) {
        playbackCall(owner, "DELETE", "/api/hls/$sid")
    }
    suspend fun podcasts() = json.decodeFromString<List<Podcast>>(call("GET", "/api/podcasts"))
    internal suspend fun podcast(id: Int, owner: PlaybackOwner) =
        json.decodeFromString<PodcastDetail>(playbackCall(owner, "GET", "/api/podcasts/$id"))
    suspend fun subscribe(feed: String) = json.decodeFromString<Id>(call("POST", "/api/podcasts", """{"url":"$feed"}""")).id
    suspend fun librivox(q: String) = json.decodeFromString<List<LibriBook>>(call("GET", "/api/librivox?q=" + enc(q)))
    internal suspend fun saveEpisodeProgress(owner: PlaybackOwner, id: Int, pos: Double, duration: Double) {
        playbackCall(owner, "PUT", "/api/podcasts/episodes/$id/progress", """{"pos":$pos,"duration":$duration}""")
    }
    internal suspend fun markers(id: Int, owner: PlaybackOwner? = null) =
        json.decodeFromString<List<Marker>>(mediaCall(owner, "GET", "/api/media/$id/markers"))
    internal suspend fun chapters(id: Int, owner: PlaybackOwner? = null) =
        json.decodeFromString<List<Chapter>>(mediaCall(owner, "GET", "/api/media/$id/chapters"))
    internal suspend fun trickplay(id: Int, owner: PlaybackOwner? = null) =
        json.decodeFromString<Trickplay>(mediaCall(owner, "GET", "/api/media/$id/trickplay"))
    /** Something another device sent to this one ("Continue on TV"): the item to play and where to resume, or null. */
    /** NextDNS profile id (or DoH url) the server holds for the browser's filtering; "" = none. */
    suspend fun dns(): String = json.parseToJsonElement(call("GET", "/api/dns")).jsonObject["id"]?.jsonPrimitive?.content ?: ""
    suspend fun handoff(): Item? {
        val o = json.parseToJsonElement(call("GET", "/api/handoff")).jsonObject
        val id = o["itemId"]?.jsonPrimitive?.int ?: return null
        val pos = o["pos"]?.jsonPrimitive?.double ?: 0.0
        return Item(id, "movie", movie(id).title, progress = Progress(pos = pos, resumable = pos > 1))
    }
    internal suspend fun next(id: Int, owner: PlaybackOwner? = null): Item {
        val next = json.decodeFromString<Item>(mediaCall(owner, "GET", "/api/media/$id/next"))
        return owner?.item(next) ?: next
    }
    internal suspend fun recordings(owner: PlaybackOwner) =
        json.decodeFromString<RecList>(mediaCall(owner, "GET", "/api/recordings")).recordings

    internal suspend fun record(owner: PlaybackOwner, channel: Int, title: String, start: Long, stop: Long) {
        mediaCall(owner, "POST", "/api/recordings", """{"channelId":$channel,"title":${json.encodeToString(title)},"start":$start,"stop":$stop}""")
    }

    internal suspend fun deleteRecording(owner: PlaybackOwner, id: Int) {
        mediaCall(owner, "DELETE", "/api/recordings/$id")
    }
    /** Playlists (per profile) or collections (shared): `kind` is the API path segment. */
    suspend fun lists(kind: String) = json.decodeFromString<List<ListRef>>(call("GET", "/api/$kind"))
    suspend fun listItems(kind: String, id: Int): ListDetail {
        val owner = mediaOwner(kind, id.toString())
        val list = json.decodeFromString<ListDetail>(browse(owner, "/api/$kind/$id"))
        return list.copy(items = list.items.map(owner::item))
    }
    suspend fun games() = json.decodeFromString<List<Game>>(call("GET", "/api/games"))
    suspend fun books() = json.decodeFromString<List<BookItem>>(call("GET", "/api/books"))
    internal suspend fun book(id: Int, owner: PlaybackOwner) =
        json.decodeFromString<BookDetail>(playbackCall(owner, "GET", "/api/books/$id"))
    internal suspend fun downloadPdf(book: BookDetail, destination: File, owner: PlaybackOwner = mediaOwner("book", book.id.toString())) = withContext(Dispatchers.IO) {
        fun download(path: String?): Boolean {
            ensureActive()
            check(!path.isNullOrEmpty()) { "This PDF has no file" }
            val connection = URL(owner.absolute(path)).openConnection() as HttpURLConnection
            try {
                if (owner.connection != null) connection.instanceFollowRedirects = false
                connection.connectTimeout = 8000
                connection.readTimeout = 20000
                val status = connection.responseCode
                if (status == 401) return false
                check(status == 200) { "HTTP $status" }
                connection.inputStream.use { input ->
                    destination.outputStream().use { output ->
                        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                        while (true) {
                            ensureActive()
                            val count = input.read(buffer)
                            if (count < 0) break
                            output.write(buffer, 0, count)
                        }
                    }
                }
                return true
            } finally { connection.disconnect() }
        }
        if (!download(book.file)) {
            val fresh = book(book.id, owner)
            check(fresh.format == "pdf" && download(fresh.file)) { "The PDF link could not be renewed" }
        }
    }
    internal suspend fun saveBookProgress(owner: PlaybackOwner, id: Int, loc: String, pct: Double) {
        playbackCall(owner, "PUT", "/api/books/$id/progress", buildJsonObject {
            put("loc", loc)
            put("pct", pct)
        }.toString())
    }
    suspend fun comics() = json.decodeFromString<List<ComicItem>>(call("GET", "/api/comics"))
    internal suspend fun comic(id: Int, owner: PlaybackOwner) =
        json.decodeFromString<ComicDetail>(playbackCall(owner, "GET", "/api/comics/$id"))
    internal suspend fun saveComicPage(owner: PlaybackOwner, id: Int, page: Int) {
        playbackCall(owner, "PUT", "/api/comics/$id/progress", """{"page":$page}""")
    }
    suspend fun photoAlbums() = json.decodeFromString<List<PhotoAlbum>>(call("GET", "/api/photos/albums"))
    internal suspend fun photos(album: String, owner: PlaybackOwner) =
        json.decodeFromString<List<Photo>>(playbackCall(owner, "GET", "/api/photos?album=" + enc(album)))
}
