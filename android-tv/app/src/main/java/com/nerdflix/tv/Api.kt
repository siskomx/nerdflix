package com.nerdflix.tv

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

@Serializable data class Progress(val pos: Double = 0.0, val duration: Double = 0.0, val watched: Boolean = false, val resumable: Boolean = false)
@Serializable data class Item(
    val id: Int, val type: String, val title: String, val year: Int? = null, val season: Int? = null, val episode: Int? = null,
    val poster: String? = null, val backdrop: String? = null, val overview: String? = null, val duration: Double? = null, val progress: Progress? = null, val art: String? = null,
    val rating: Double? = null, val certification: String? = null, val nextUp: Boolean = false,
) {
    val label get() = if (season != null) "$title  S$season·E$episode" else title
}
@Serializable data class Show(val key: String, val title: String, val poster: String? = null, val episodes: Int = 0, val seasons: Int = 0)
@Serializable data class Album(val key: String, val album: String, val artist: String, val tracks: Int = 0, val art: String? = null)
@Serializable data class ItemList(val items: List<Item> = emptyList())
@Serializable data class Season(val season: Int, val episodes: List<Item> = emptyList())
@Serializable data class Person(val name: String, val role: String = "", val photo: String? = null, val id: Int? = null)
@Serializable data class PersonShow(val key: String, val title: String, val poster: String? = null)
@Serializable data class PersonInfo(val name: String, val bio: String = "", val born: String? = null, val place: String? = null, val movies: List<Item> = emptyList(), val shows: List<PersonShow> = emptyList())
@Serializable data class Meta(val cast: List<Person> = emptyList(), val crew: List<Person> = emptyList(), val tagline: String? = null)
@Serializable data class ShowDetail(val title: String, val overview: String? = null, val seasons: List<Season> = emptyList(), val meta: Meta? = null)
@Serializable data class MovieDetail(val id: Int, val title: String, val year: Int? = null, val overview: String? = null, val backdrop: String? = null, val meta: Meta? = null, val similar: List<Item> = emptyList())
@Serializable data class Because(val because: String, val items: List<Item> = emptyList())
@Serializable data class Slot(val start: Long, val end: Long = 0, val stop: Long = 0, val title: String = "", val desc: String = "", val item: Item? = null)
@Serializable data class LibNow(val start: Long, val end: Long, val item: Item, val offset: Double = 0.0)
@Serializable data class LibChannel(val id: Int, val number: Int, val name: String, val now: LibNow, val slots: List<Slot> = emptyList())
@Serializable data class LiveChannel(val id: Int, val number: Int, val label: String = "", val name: String, val logo: String? = null, val group: String? = null, val slots: List<Slot> = emptyList())
@Serializable data class NowPlaying(val title: String? = null)
/** A live channel as a playable Item (negative id = channel id). Radio channels (group "Radio...") carry their logo in `art` and "radio" in `overview`. */
fun LiveChannel.asItem() = Item(id = -id, type = "live", title = name, art = logo, overview = if (group?.startsWith("Radio", true) == true) "radio" else null)
@Serializable data class LiveGuide(val channels: List<LiveChannel> = emptyList())
@Serializable data class Found(val items: List<Item> = emptyList(), val shows: List<Show> = emptyList())
@Serializable data class Me(val profileName: String = "Profile", val locked: Boolean = false)
@Serializable data class Account(val name: String, val token: String)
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

@Serializable data class Rec(val id: Int, val title: String, val channel: String? = null, val start: Long, val stop: Long, val status: String = "", val error: String? = null)
@Serializable data class RecList(val recordings: List<Rec> = emptyList())

@Serializable data class Chapter(val title: String = "", val start: Double, val end: Double)
@Serializable data class Trickplay(val status: String, val url: String? = null, val interval: Int = 10, val count: Int = 0, val cols: Int = 10, val w: Int = 160, val h: Int = 90)

/** Server address + device token live in SharedPreferences; the token is the only credential the TV ever holds. */
object Api {
    private val json = Json { ignoreUnknownKeys = true }
    private const val CAPS = """{"containers":["mp4","mkv","webm"],"video":["h264","hevc","vp9","av1"],"audio":["aac","mp3","ac3","eac3","opus","flac"]}"""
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

    fun load(c: Context) {
        appCtx = c.applicationContext
        val p = c.getSharedPreferences("hmp", 0); base = p.getString("base", "") ?: ""; token = p.getString("token", "") ?: ""
        alt = (p.getString("alt", "") ?: "").split(' ').filter { it.isNotBlank() }
        accounts = runCatching { json.decodeFromString<List<Account>>(p.getString("accounts", "[]") ?: "[]") }.getOrDefault(emptyList())
    }
    fun save(c: Context) { c.getSharedPreferences("hmp", 0).edit().putString("base", base).putString("token", token).putString("alt", alt.joinToString(" ")).putString("accounts", json.encodeToString(accounts)).apply() }
    /** Removes the current profile from this TV; falls back to another saved one if any. */
    fun signOut(c: Context) { accounts = accounts.filter { it.token != token }; token = accounts.firstOrNull()?.token ?: ""; save(c) }
    fun switchTo(c: Context, a: Account) { token = a.token; save(c) }
    /** Names the new token after its profile and remembers it. */
    suspend fun remember(c: Context) {
        val name = runCatching { me().profileName }.getOrDefault("Profile")
        accounts = accounts.filter { it.token != token && it.name != name } + Account(name, token); save(c)
        refreshEndpoints()
    }

    fun normalise(raw: String): String {
        val s = raw.trim().trimEnd('/')
        return if (s.startsWith("http://") || s.startsWith("https://")) s else "http://$s"
    }

    fun image(path: String?, size: String = "w342") = path?.let { "$base/api/img/$size/${it.trimStart('/')}" }
    fun absolute(url: String) = if (url.startsWith("/")) base + url else url

    /** The first fallback address whose /api/health answers becomes [base]; false when none does. */
    private suspend fun failover(): Boolean = withContext(Dispatchers.IO) {
        for (u in alt) {
            val ok = runCatching {
                val c = URL("$u/api/health").openConnection() as HttpURLConnection
                try { c.connectTimeout = 2500; c.readTimeout = 2500; c.responseCode == 200 } finally { c.disconnect() }
            }.getOrDefault(false)
            if (ok) { alt = fallbacksAfterSwitch(base, u, alt); base = u; appCtx?.let { save(it) }; return@withContext true }
        }
        false
    }

    /** Learns the server's other addresses (needs a token). Quietly does nothing when offline or the server predates /api/endpoints. */
    suspend fun refreshEndpoints() {
        runCatching {
            val j = json.parseToJsonElement(call("GET", "/api/endpoints")).jsonObject
            val known = listOf("lan", "direct").mapNotNull { (j[it] as? JsonPrimitive)?.contentOrNull }
            alt = fallbacksAfterSwitch(base, base, alt, known); appCtx?.let { save(it) }
        }
    }

    private suspend fun call(method: String, path: String, body: String? = null, tok: String = token): String =
        try { callOnce(method, path, body, tok) } catch (e: java.io.IOException) { if (failover()) callOnce(method, path, body, tok) else throw e }

    private suspend fun callOnce(method: String, path: String, body: String? = null, tok: String = token, origin: String = base): String = withContext(Dispatchers.IO) {
        val c = URL(origin + path).openConnection() as HttpURLConnection
        try {
            c.requestMethod = method; c.connectTimeout = 8000; c.readTimeout = 20000
            if (tok.isNotEmpty()) c.setRequestProperty("Authorization", "Bearer $tok")
            if (body != null) { c.doOutput = true; c.setRequestProperty("Content-Type", "application/json"); c.outputStream.use { it.write(body.toByteArray()) } }
            if (c.responseCode == 401) throw Unauthorized()
            if (c.responseCode !in 200..299) throw IllegalStateException("HTTP ${c.responseCode}")
            c.inputStream.bufferedReader().readText()
        } finally { c.disconnect() }
    }

    class Unauthorized : Exception("unauthorized")

    // A newly selected server is unpaired. Don't send a saved bearer or fail over to another server.
    suspend fun startPairing(name: String) = json.decodeFromString<Pairing>(callOnce("POST", "/api/pair/start", """{"name":"$name"}""", tok = ""))
    suspend fun poll(p: Pairing) = json.decodeFromString<Poll>(callOnce("POST", "/api/pair/poll", """{"code":"${p.code}","pollSecret":"${p.pollSecret}"}""", tok = ""))
    /** Per-profile PIN (set in the web app): asked before switching to a saved profile that has one. Checked with that profile's own token. */
    suspend fun lockedFor(a: Account) = runCatching { json.decodeFromString<Me>(call("GET", "/api/me", tok = a.token)).locked }.getOrDefault(false)
    suspend fun verifyPin(a: Account, pin: String) = runCatching { call("POST", "/api/profile/pin/verify", """{"pin":"$pin"}""", a.token) }.isSuccess
    suspend fun me() = json.decodeFromString<Me>(call("GET", "/api/me"))
    private val legacyLayout by lazy {
        val resource = checkNotNull(Api::class.java.getResourceAsStream("/home.json"))
        json.decodeFromString<List<HomeSection>>(resource.bufferedReader().use { it.readText() })
    }

    suspend fun home(): Home {
        val data = json.parseToJsonElement(call("GET", "/api/home")).jsonObject
        val layout = homeLayout(json, data, legacyLayout)
        val collections = if (layout.none { it.source == "collections" }) emptyList() else try {
            json.decodeFromString<List<ListDetail>>(call("GET", "/api/collections"))
        } catch (e: kotlinx.coroutines.CancellationException) { throw e }
          catch (e: Unauthorized) { throw e }
          catch (_: Exception) { emptyList() }
        return decodeHome(json, data, layout, collections)
    }
    private fun enc(s: String) = java.net.URLEncoder.encode(s, "UTF-8").replace("+", "%20")
    suspend fun dismissHistory(id: Int) { call("DELETE", "/api/history/$id") }
    suspend fun dismissContinue(extra: ContinueExtra) { call("DELETE", "/api/continue/" + extra.key) }
    suspend fun movies() = json.decodeFromString<ItemList>(call("GET", "/api/movies?sort=az")).items
    suspend fun items(path: String) = json.decodeFromString<List<Item>>(call("GET", path))
    suspend fun shows() = json.decodeFromString<List<Show>>(call("GET", "/api/shows"))
    suspend fun albums() = json.decodeFromString<List<Album>>(call("GET", "/api/music/albums"))
    suspend fun albumTracks(key: String) = items("/api/music/albums/" + enc(key))
    suspend fun person(name: String, id: Int?) = json.decodeFromString<PersonInfo>(call("GET", "/api/people?name=" + enc(name) + (id?.let { "&id=$it" } ?: "")))
    suspend fun movie(id: Int) = json.decodeFromString<MovieDetail>(call("GET", "/api/media/$id"))
    suspend fun show(key: String) = json.decodeFromString<ShowDetail>(call("GET", "/api/shows/" + java.net.URLEncoder.encode(key, "UTF-8").replace("+", "%20")))
    private fun atQ(at: Long?) = at?.let { "&at=$it" } ?: ""
    suspend fun libraryGuide(at: Long? = null) = json.decodeFromString<List<LibChannel>>(call("GET", "/api/tv/guide?hours=3" + atQ(at)))
    suspend fun liveGuide(at: Long? = null, radio: String = "no") = json.decodeFromString<LiveGuide>(call("GET", "/api/live/guide?hours=3&limit=300&radio=$radio" + atQ(at))).channels
    /** Favourite channel keys for the current profile, stored on the server (t<id> live, l<id> library; same keys as the web app). */
    suspend fun favs() = json.decodeFromString<List<String>>(call("GET", "/api/tv/favs"))
    suspend fun saveFavs(keys: Collection<String>) { call("PUT", "/api/tv/favs", json.encodeToString(keys.toList())) }
    suspend fun nowPlaying(channel: Int) = json.decodeFromString<NowPlaying>(call("GET", "/api/live/channels/$channel/nowplaying")).title
    suspend fun livePlayback(channel: Int, replace: String? = null, audio: Int? = null, sub: Int? = null, direct: Boolean = false) = json.decodeFromString<Playback>(call("POST", "/api/live/channels/$channel/playback", listOfNotNull(replace?.let { "\"replace\":\"$it\"" }, audio?.let { "\"audio\":$it" }, sub?.let { "\"sub\":$it" }, "\"direct\":true".takeIf { direct }).joinToString(",", "{", "}")))
    suspend fun search(q: String) = json.decodeFromString<Found>(call("GET", "/api/search?q=" + enc(q)))
    suspend fun playback(id: Int, start: Double, audioIndex: Int? = null, force: Boolean = false, burnSub: Int? = null): Playback {
        val request = buildJsonObject {
            put("caps", json.parseToJsonElement(CAPS))
            put("start", start)
            audioIndex?.let { put("audioIndex", it) }
            if (force) put("forceTranscode", true)
            burnSub?.let { put("burnSub", it) }
        }
        return json.decodeFromString(call("POST", "/api/media/$id/playback", request.toString()))
    }
    internal suspend fun castPlayback(owner: PlaybackOwner, id: Int, start: Double) =
        json.decodeFromString<Playback>(playbackCall(owner, "POST", "/api/media/$id/playback", """{"cast":true,"start":$start}"""))
    internal class PlaybackOwner(val credential: String, val origins: List<String>)

    internal fun playbackOwner() = PlaybackOwner(token, (listOf(base) + alt).filter { it.isNotBlank() }.distinct())

    private suspend fun playbackCall(owner: PlaybackOwner, method: String, path: String, body: String? = null): String {
        // Progress and teardown can outlive a profile switch. Use only the session's own connection.
        val preferred = base.takeIf { token == owner.credential && it in owner.origins }
        val origins = listOfNotNull(preferred) + owner.origins.filterNot { it == preferred }
        var failure: java.io.IOException? = null
        for (origin in origins) {
            try {
                return callOnce(method, path, body, owner.credential, origin)
            } catch (e: java.io.IOException) {
                failure = e
            }
        }
        throw failure ?: java.io.IOException("No playback server")
    }

    internal suspend fun saveProgress(owner: PlaybackOwner, id: Int, pos: Double, duration: Double) {
        playbackCall(owner, "PUT", "/api/media/$id/progress", """{"pos":$pos,"duration":$duration}""")
    }
    internal suspend fun stopSession(owner: PlaybackOwner, sid: String) {
        playbackCall(owner, "DELETE", "/api/hls/$sid")
    }
    suspend fun podcasts() = json.decodeFromString<List<Podcast>>(call("GET", "/api/podcasts"))
    suspend fun podcast(id: Int) = json.decodeFromString<PodcastDetail>(call("GET", "/api/podcasts/$id"))
    suspend fun subscribe(feed: String) = json.decodeFromString<Id>(call("POST", "/api/podcasts", """{"url":"$feed"}""")).id
    suspend fun librivox(q: String) = json.decodeFromString<List<LibriBook>>(call("GET", "/api/librivox?q=" + enc(q)))
    internal suspend fun saveEpisodeProgress(owner: PlaybackOwner, id: Int, pos: Double, duration: Double) {
        playbackCall(owner, "PUT", "/api/podcasts/episodes/$id/progress", """{"pos":$pos,"duration":$duration}""")
    }
    suspend fun markers(id: Int) = json.decodeFromString<List<Marker>>(call("GET", "/api/media/$id/markers"))
    suspend fun chapters(id: Int) = json.decodeFromString<List<Chapter>>(call("GET", "/api/media/$id/chapters"))
    suspend fun trickplay(id: Int) = json.decodeFromString<Trickplay>(call("GET", "/api/media/$id/trickplay"))
    /** Something another device sent to this one ("Continue on TV"): the item to play and where to resume, or null. */
    /** NextDNS profile id (or DoH url) the server holds for the browser's filtering; "" = none. */
    suspend fun dns(): String = json.parseToJsonElement(call("GET", "/api/dns")).jsonObject["id"]?.jsonPrimitive?.content ?: ""
    suspend fun handoff(): Item? {
        val o = json.parseToJsonElement(call("GET", "/api/handoff")).jsonObject
        val id = o["itemId"]?.jsonPrimitive?.int ?: return null
        val pos = o["pos"]?.jsonPrimitive?.double ?: 0.0
        return Item(id, "movie", movie(id).title, progress = Progress(pos = pos, resumable = pos > 1))
    }
    suspend fun next(id: Int) = json.decodeFromString<Item>(call("GET", "/api/media/$id/next"))
    suspend fun recordings() = json.decodeFromString<RecList>(call("GET", "/api/recordings")).recordings
    suspend fun record(channel: Int, title: String, start: Long, stop: Long) { call("POST", "/api/recordings", """{"channelId":$channel,"title":${json.encodeToString(title)},"start":$start,"stop":$stop}""") }
    suspend fun deleteRecording(id: Int) { call("DELETE", "/api/recordings/$id") }
    /** Playlists (per profile) or collections (shared): `kind` is the API path segment. */
    suspend fun lists(kind: String) = json.decodeFromString<List<ListRef>>(call("GET", "/api/$kind"))
    suspend fun listItems(kind: String, id: Int) = json.decodeFromString<ListDetail>(call("GET", "/api/$kind/$id"))
    suspend fun games() = json.decodeFromString<List<Game>>(call("GET", "/api/games"))
    suspend fun books() = json.decodeFromString<List<BookItem>>(call("GET", "/api/books"))
    suspend fun book(id: Int) = json.decodeFromString<BookDetail>(call("GET", "/api/books/$id"))
    internal suspend fun downloadPdf(book: BookDetail, destination: File) = withContext(Dispatchers.IO) {
        val origin = base
        val profileToken = token
        fun download(path: String?): Boolean {
            ensureActive()
            check(!path.isNullOrEmpty()) { "This PDF has no file" }
            val connection = URL(if (path.startsWith("/")) origin + path else path).openConnection() as HttpURLConnection
            try {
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
            val fresh = json.decodeFromString<BookDetail>(callOnce("GET", "/api/books/${book.id}", tok = profileToken, origin = origin))
            check(fresh.format == "pdf" && download(fresh.file)) { "The PDF link could not be renewed" }
        }
    }
    suspend fun saveBookProgress(id: Int, loc: String, pct: Double) {
        call("PUT", "/api/books/$id/progress", buildJsonObject {
            put("loc", loc)
            put("pct", pct)
        }.toString())
    }
    suspend fun comics() = json.decodeFromString<List<ComicItem>>(call("GET", "/api/comics"))
    suspend fun comic(id: Int) = json.decodeFromString<ComicDetail>(call("GET", "/api/comics/$id"))
    suspend fun saveComicPage(id: Int, page: Int) { call("PUT", "/api/comics/$id/progress", """{"page":$page}""") }
    suspend fun photoAlbums() = json.decodeFromString<List<PhotoAlbum>>(call("GET", "/api/photos/albums"))
    suspend fun photos(album: String) = json.decodeFromString<List<Photo>>(call("GET", "/api/photos?album=" + enc(album)))
}
