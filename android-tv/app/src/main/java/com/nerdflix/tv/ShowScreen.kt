package com.nerdflix.tv

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.window.Dialog
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.ButtonDefaults
import coil.compose.AsyncImage
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun ShowScreen(key: String, onPlay: (Item) -> Unit, onPerson: (Person) -> Unit, onBack: () -> Unit = {}) {
    val profile = remember(key) { Api.token }
    var detail by remember(key) { mutableStateOf(ScreenCache.get<ShowDetail>("show/$key")) }
    var failed by remember(key) { mutableStateOf(false) }
    var retry by remember(key) { mutableIntStateOf(0) }
    LaunchedEffect(key, retry) {
        failed = false
        try { detail = Api.show(key).also { ScreenCache.put("show/$key", it, profile) } }
        catch (e: CancellationException) { throw e }
        catch (_: Exception) { failed = true }
    }
    val d = detail
    if (d == null) {
        Column(Modifier.fillMaxSize().padding(TvDesign.gutter), verticalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
            DetailButton("←  Series", onBack)
            Text(if (failed) "Can't load this show." else "Loading…")
            if (failed) DetailButton("Retry", { retry++ })
        }
        return
    }
    val target = remember(d) { showTarget(d) }
    val episode = target?.episode
    val owner = remember(episode) { episode?.let { Api.playbackOwner(it) } }
    val scope = rememberCoroutineScope()
    var note by remember(key) { mutableStateOf("") }
    fun toggleWatched(e: Item) {
        val on = e.progress?.watched != true
        scope.launch {
            try { Api.setWatched(Api.playbackOwner(e), e.id, on); note = if (on) "Marked watched" else "Marked unwatched"; retry++ }
            catch (error: CancellationException) { throw error }
            catch (_: Exception) { note = "Couldn't change this. Check the connection and try again." }
        }
    }
    var season by rememberSaveable(key) { mutableStateOf(episode?.season ?: d.seasons.firstOrNull()?.season) }
    var cast by rememberSaveable(key) { mutableStateOf(false) }
    var about by rememberSaveable(key) { mutableStateOf(false) }
    var focusedEpisode by remember(key, season, cast) { mutableStateOf<Item?>(null) }
    val seriesOwner = remember(key) { Api.mediaOwner("show", key) }
    val backdrop = seriesOwner.image(d.backdrop, "w1280")
        ?: owner?.image(episode?.backdrop, "w1280")
        ?: seriesOwner.image(d.poster, "w780") ?: owner?.image(episode?.poster, "w780")
    DetailLayout(backdrop, "Series", onBack, series = true, hero = {
        val seasons = d.seasons.size.takeIf { it > 0 }?.let { "$it " + if (it == 1) "season" else "seasons" }
        DetailTitle(d.title, listOfNotNull(d.genres.firstOrNull(), seasons).joinToString("   /   ").ifBlank { null })
        HeroFacts(listOfNotNull(episode?.season?.let(::seasonLabel), episode?.episode?.let { "Episode $it" },
            episode?.title?.takeIf { it != d.title }), episode?.certification)
        DetailSynopsis(episode?.overview ?: d.overview)
        EpisodeActions(episode, target?.action, owner, onPlay, { about = true }, key)
    }) {
        LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            items(d.seasons, key = { it.season }) { s ->
                DetailTab(seasonLabel(s.season), !cast && season == s.season) { season = s.season; cast = false }
            }
            if (d.meta.hasPeople()) item { DetailTab("Cast & crew", cast) { cast = true } }
        }
        if (cast) CastCrew(d.meta, onPerson)
        else {
            val episodes = d.seasons.firstOrNull { it.season == season }?.episodes.orEmpty()
            LazyRow(horizontalArrangement = Arrangement.spacedBy(TvDesign.gap), contentPadding = PaddingValues(vertical = 5.dp)) {
                items(episodes, key = { it.id }) { e ->
                    val art = Api.playbackOwner(e)
                    DetailCard(
                        label = e.episode?.let { "$it. ${e.title}" } ?: e.title,
                        image = art.image(e.backdrop ?: e.poster, "w500"),
                        subtitle = listOfNotNull(e.durationLabel(), e.watchStatus(), "Up next".takeIf {
                            e.id == episode?.id && target?.action == "Play next"
                        }).joinToString(" · "),
                        progress = e.progressFraction(),
                        onFocus = { focused ->
                            if (focused) focusedEpisode = e
                            else if (focusedEpisode == e) focusedEpisode = null
                        },
                        onHold = { toggleWatched(e) },
                    ) { onPlay(e) }
                }
            }
            focusedEpisode?.let { focused ->
                val watched = episodes.firstOrNull { it.id == focused.id }?.progress?.watched == true
                Text(note.ifEmpty { "Hold OK to mark " + if (watched) "unwatched" else "watched" }, color = TvMuted, fontSize = 12.sp)
                LaunchedEffect(note) { if (note.isNotEmpty()) { delay(2500); note = "" } }
                focused.overview?.takeIf { it.isNotBlank() && focused.id != episode?.id }?.let { synopsis ->
                    Text(listOfNotNull(focused.episode?.let { "Episode $it" }, synopsis).joinToString("  ·  "),
                        Modifier.widthIn(max = 650.dp), color = TvMuted, fontSize = TvDesign.caption, maxLines = 2,
                        overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
    if (about) DetailMore(d.title, d.overview ?: episode?.overview, episode, owner, d.vote, { about = false }, onPlay) { retry++ }
}

private fun seasonLabel(number: Int) = if (number == 0) "Specials" else "Season $number"

/** Cast and crew rows of round photos (TMDB profile images); a person without a photo shows their initial. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun CastCrew(m: Meta?, onPerson: ((Person) -> Unit)?, imageFor: (String) -> String? = { Api.image(it, "w185") }) {
    if (m == null) return
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        for ((title, list) in listOf("Cast" to m.cast, "Crew" to m.crew)) if (list.isNotEmpty()) {
            Text(title, fontSize = 20.sp)
            LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                items(list.size) { i ->
                    val p = list[i]
                    val portrait: @Composable ColumnScope.() -> Unit = {
                        Column(Modifier.padding(8.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                            Box(Modifier.size(84.dp).clip(androidx.compose.foundation.shape.CircleShape).background(Color(0xFF333333)), contentAlignment = androidx.compose.ui.Alignment.Center) {
                                Text(p.name.take(1), fontSize = 28.sp, color = Color(0xFF888888))
                                if (p.photo != null) coil.compose.AsyncImage(imageFor(p.photo), p.name, Modifier.fillMaxSize(), contentScale = androidx.compose.ui.layout.ContentScale.Crop)
                            }
                            Text(p.name, fontSize = 12.sp, maxLines = 2, modifier = Modifier.padding(top = 6.dp))
                            if (p.role.isNotBlank()) Text(p.role, fontSize = 11.sp, maxLines = 1, color = TvMuted)
                        }
                    }
                    if (onPerson == null) Column(Modifier.width(120.dp), content = portrait)
                    else Card(onClick = { onPerson(p) }, modifier = Modifier.width(120.dp), content = portrait)
                }
            }
        }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun MovieScreen(
    item: Item,
    onPlay: (Item) -> Unit,
    onPerson: (Person) -> Unit,
    onMovie: (Item) -> Unit = {},
    onBack: () -> Unit = {},
) {
    val owner = remember(item) { Api.playbackOwner(item) }
    var detail by remember(owner, item.id) { mutableStateOf<MovieDetail?>(null) }
    LaunchedEffect(owner, item.id) {
        try { detail = Api.movie(item.id, owner.takeIf { item.source != null }) }
        catch (e: CancellationException) { throw e }
        catch (_: Exception) { /* The playable item already carries the basic metadata. */ }
    }
    val d = detail
    var changed by remember(item) { mutableStateOf<Boolean?>(null) } // marked watched or unwatched on this page
    val shown = changed?.let { item.copy(progress = Progress(watched = it), presentation = null) } ?: item
    var reload by remember(owner, item.id) { mutableIntStateOf(0) }
    LaunchedEffect(reload) {
        if (reload > 0) runCatching { detail = Api.movie(item.id, owner.takeIf { item.source != null }) }
    }
    val overview = d?.overview ?: item.overview
    val genres = d?.genres.orEmpty().ifEmpty { item.genres }
    val tagline = (d?.tagline ?: d?.meta?.tagline)?.takeIf { it.isNotBlank() }
    val rating = item.rating?.takeIf { it > 0 }?.let { "★ %.1f".format(it) }
    val versions = d?.versions.orEmpty()
    val tabs = buildList {
        if (!d?.similar.isNullOrEmpty()) add("More like this")
        if (d?.meta.hasPeople()) add("Cast & crew")
        if (versions.size > 1) add("Versions")
        if (tagline != null || rating != null || genres.size > 1) add("About")
    }
    var selection by rememberSaveable(owner.origins, item.id) { mutableStateOf<String?>(null) }
    val tab = selection?.takeIf { it in tabs } ?: tabs.firstOrNull()
    var more by rememberSaveable(owner.origins, item.id) { mutableStateOf(false) }
    DetailLayout(owner.image(d?.backdrop ?: item.backdrop ?: item.poster, "w1280"), "Back", onBack, series = false, hero = {
        DetailTitle(item.title)
        HeroFacts(listOfNotNull(item.year?.toString(), item.durationLabel(), genres.firstOrNull()), item.certification, item.resolution)
        DetailSynopsis(overview)
        d?.meta?.cast?.takeIf { it.isNotEmpty() }?.let { people ->
            Text("Starring   " + people.take(3).joinToString { it.name }, color = TvMuted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        EpisodeActions(shown, if (shown.canResume()) "Resume" else "Play", owner, onPlay, { more = true }, item.id)
    }) {
        if (tabs.isNotEmpty()) LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp), contentPadding = PaddingValues(horizontal = 6.dp, vertical = 5.dp)) {
            items(tabs, key = { it }) { name -> DetailTab(name, name == tab) { selection = name } }
        }
        when (tab) {
            "More like this" -> LazyRow(horizontalArrangement = Arrangement.spacedBy(TvDesign.gap), contentPadding = PaddingValues(vertical = 5.dp)) {
                items(d?.similar.orEmpty(), key = { it.id }) { candidate ->
                    val related = owner.item(candidate)
                    DetailCard(related.title, owner.image(related.backdrop ?: related.poster, "w500")) { onMovie(related) }
                }
            }
            "Cast & crew" -> CastCrew(d?.meta, onPerson.takeIf {
                // Person routes use the active catalog. Never resolve a remote ID against it.
                val active = Api.playbackOwner().connection?.owner
                val source = item.source?.owner
                source == null || (active != null && source.serverId == active.serverId && source.profileId == active.profileId)
            }) { owner.image(it, "w185") }
            "Versions" -> LazyRow(horizontalArrangement = Arrangement.spacedBy(TvDesign.gap),
                contentPadding = PaddingValues(vertical = 5.dp)) {
                items(versions, key = { it.id }) { version ->
                    val label = if (version.resolution == "2160p") "4K" else version.resolution ?: "Video"
                    val name = if (version.id == item.id) "$label · Current" else label
                    val size = version.size?.takeIf { it > 0 }?.let {
                        android.text.format.Formatter.formatShortFileSize(androidx.compose.ui.platform.LocalContext.current, it)
                    }
                    DetailButton(listOfNotNull(name, size).joinToString(" · "), {
                        val playback = if (version.id == item.id) item else
                            owner.item(item.copy(id = version.id, progress = null, presentation = null,
                                resolution = version.resolution, source = null))
                        onPlay(playback)
                    })
                }
            }
            "About" -> {
                tagline?.let { Text(it, fontWeight = FontWeight.Medium) }
                val facts = listOfNotNull(rating, genres.joinToString("  ·  ").takeIf { it.isNotBlank() })
                if (facts.isNotEmpty()) Text(facts.joinToString("  ·  "), color = TvMuted, fontSize = TvDesign.body)
            }
            null -> Unit
        }
    }
    if (more) DetailMore(item.title, overview, shown, owner, d?.vote ?: 0, { more = false }, onPlay) { on -> on?.let { changed = it }; reload++ }
}

private fun Meta?.hasPeople() = this != null && (cast.isNotEmpty() || crew.isNotEmpty())

internal fun Item.durationLabel(): String? = duration?.takeIf { it > 0 }?.let {
    val minutes = (it / 60).toInt().coerceAtLeast(1)
    if (minutes < 60) "$minutes min" else "${minutes / 60}h ${minutes % 60}m"
}

private fun Item.canResume() = presentation?.let { it.action == "resume" } ?: (progress?.resumable == true)

private fun Item.watchStatus(): String? {
    if (progress?.watched == true) return "Watched"
    if (!canResume()) return null
    return presentation?.remainingMinutes?.takeIf { it > 0 }?.let { "$it min left" }
        ?: progress?.let { remainingLabel(it.duration - it.pos) }
}

private fun Item.progressFraction(): Float {
    if (progress?.watched == true) return 1f
    return (presentation?.progressPercent?.let { it / 100f }
        ?: progress?.takeIf { it.duration > 0 }?.let { (it.pos / it.duration).toFloat() }
        ?: 0f).coerceIn(0f, 1f)
}

@Composable
private fun DetailLayout(
    artwork: String?,
    backLabel: String,
    onBack: () -> Unit,
    series: Boolean,
    hero: @Composable ColumnScope.() -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    val background = MaterialTheme.colorScheme.background
    Box(Modifier.fillMaxSize().background(background)) {
        if (artwork != null) Box(Modifier.fillMaxWidth().height(428.dp)) {
            AsyncImage(artwork, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
            Box(Modifier.fillMaxSize().background(Brush.horizontalGradient(
                0f to background.copy(alpha = 0.98f), 0.36f to background.copy(alpha = 0.72f),
                1f to background.copy(alpha = 0.06f),
            )))
            Box(Modifier.fillMaxSize().background(Brush.verticalGradient(
                0f to background.copy(alpha = 0.2f), 0.56f to Color.Transparent, 0.94f to background,
            )))
        }
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(top = 15.dp, bottom = 18.dp)) {
            item {
                Row(Modifier.fillMaxWidth().padding(horizontal = TvDesign.gutter), verticalAlignment = Alignment.CenterVertically) {
                    DetailButton("←  $backLabel", onBack, plain = true)
                    Spacer(Modifier.weight(1f))
                    Text(detailClock(), fontSize = 13.sp)
                }
            }
            item {
                Column(
                    Modifier.padding(start = TvDesign.gutter, end = TvDesign.gutter, top = if (series) 32.dp else 25.dp)
                        .widthIn(max = 465.dp).heightIn(min = if (series) 220.dp else 248.dp),
                    verticalArrangement = Arrangement.spacedBy(9.dp),
                    content = hero,
                )
            }
            item {
                Column(Modifier.padding(horizontal = TvDesign.gutter).padding(top = 11.dp), verticalArrangement = Arrangement.spacedBy(7.dp), content = content)
            }
        }
    }
}

@Composable
internal fun detailClock(): String {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            now = System.currentTimeMillis()
            delay(60000L - now % 60000L)
        }
    }
    return java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(now))
}

@Composable
private fun DetailTitle(title: String, eyebrow: String? = null) {
    eyebrow?.let { Text(it.uppercase(), color = TvMuted, fontSize = 12.sp, letterSpacing = 2.sp, fontWeight = FontWeight.Bold) }
    Text(title.uppercase(), fontSize = if (eyebrow == null) 70.sp else 49.sp, lineHeight = if (eyebrow == null) 70.sp else 57.sp,
        fontWeight = FontWeight.Black, fontFamily = if (eyebrow == null) tvHeroFont else FontFamily.SansSerif,
        color = MaterialTheme.colorScheme.onBackground, maxLines = 2, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun DetailSynopsis(overview: String?) {
    overview?.takeIf { it.isNotBlank() }?.let {
        Text(it, Modifier.widthIn(max = 375.dp), fontSize = TvDesign.body, lineHeight = 20.sp,
            maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun EpisodeActions(
    item: Item?, action: String?, owner: Api.PlaybackOwner?, onPlay: (Item) -> Unit, onMore: () -> Unit, page: Any,
) {
    val scope = rememberCoroutineScope()
    var listed by remember(owner, item?.id) { mutableStateOf<Boolean?>(null) }
    var saving by remember(owner, item?.id) { mutableStateOf(false) }
    val playFocus = remember { FocusRequester() }
    // Once per page: marking an episode watched changes the item here, and must not take the focus from the list.
    var placed by remember(page) { mutableStateOf(false) }
    LaunchedEffect(owner, item?.id, page) {
        if (item != null && owner != null) {
            if (!placed) { placed = true; runCatching { playFocus.requestFocus() } }
            try { listed = Api.inWatchlist(owner, item.id) }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { listed = null }
        }
    }
    Row(Modifier.padding(top = 5.dp), horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
        if (item != null && action != null) {
            val remaining = item.watchStatus()?.takeIf { action == "Resume" }
            DetailButton(listOfNotNull("▶  $action", remaining).joinToString(" · "),
                { onPlay(item) }, Modifier.focusRequester(playFocus), primary = true)
            val on = listed
            DetailButton(if (on == true) "✓  In watchlist" else "+  Watchlist", {
                if (owner != null && on != null && !saving) {
                    saving = true
                    scope.launch {
                        try { Api.setWatchlist(owner, item.id, !on); listed = !on }
                        catch (e: CancellationException) { throw e }
                        catch (_: Exception) { /* Keep the last confirmed state. */ }
                        finally { saving = false }
                    }
                }
            }, enabled = on != null)
        }
        DetailButton("•••", onMore, Modifier.width(38.dp), shape = RoundedCornerShape(50), description = "More actions")
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun DetailButton(
    label: String, onClick: () -> Unit, modifier: Modifier = Modifier, primary: Boolean = false,
    plain: Boolean = false, enabled: Boolean = true, shape: RoundedCornerShape = RoundedCornerShape(TvDesign.radius),
    description: String? = null,
) {
    val foreground = MaterialTheme.colorScheme.onBackground
    val container = if (primary) Color(0xFFFAFAFC) else if (plain) Color.Transparent else foreground.copy(alpha = .14f)
    val content = if (primary) Color(0xFF101218) else foreground
    Button(onClick, modifier.height(38.dp),
        enabled = enabled, shape = shape,
        contentPadding = if (description != null || plain) PaddingValues(horizontal = if (plain) 2.dp else 0.dp)
            else PaddingValues(horizontal = 16.dp),
        colors = ButtonDefaults.colors(
            containerColor = container, contentColor = content,
            focusedContainerColor = container, focusedContentColor = content,
        )) {
        Text(label, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
            modifier = if (description == null) Modifier else Modifier.semantics { contentDescription = description })
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun DetailTab(label: String, selected: Boolean, onSelect: () -> Unit) {
    Column(Modifier.width(IntrinsicSize.Max), horizontalAlignment = Alignment.Start) {
        DetailButton(label, onSelect, plain = true)
        Spacer(Modifier.fillMaxWidth().height(2.dp).background(if (selected) TvDesign.accent else Color.Transparent))
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun DetailCard(
    label: String, image: String?, subtitle: String = "", progress: Float = 0f,
    onFocus: (Boolean) -> Unit = {}, onHold: (() -> Unit)? = null, onClick: () -> Unit,
) {
    Column(Modifier.width(200.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Card(onClick, Modifier.fillMaxWidth().height(104.dp).onFocusChanged { onFocus(it.isFocused) }, onLongClick = onHold) {
            Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceVariant), contentAlignment = Alignment.Center) {
                Text(label, Modifier.padding(10.dp), fontSize = 16.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                AsyncImage(image, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                if (progress > 0f) Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth().padding(8.dp).height(3.dp)) {
                    Spacer(Modifier.fillMaxWidth(progress).fillMaxHeight().background(TvDesign.accent, RoundedCornerShape(4.dp)))
                }
            }
        }
        Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
        if (subtitle.isNotBlank()) Text(subtitle, maxLines = 1, color = TvMuted, fontSize = 12.sp)
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun DetailMore(
    title: String, overview: String?, item: Item?, owner: Api.PlaybackOwner?, vote: Int,
    onClose: () -> Unit, onPlay: (Item) -> Unit, onChanged: (watched: Boolean?) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var failure by remember { mutableStateOf("") }
    fun change(watched: Boolean? = null, call: suspend () -> Unit) {
        scope.launch {
            try { call(); onChanged(watched); onClose() }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { failure = "Couldn't save this. Check the connection and that the server is up to date." }
        }
    }
    val focus = remember { FocusRequester() }
    Dialog(onDismissRequest = onClose) {
        Column(Modifier.width(460.dp).background(MaterialTheme.colorScheme.surface, RoundedCornerShape(TvDesign.radius)).padding(22.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(title, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            overview?.takeIf { it.isNotBlank() }?.let { Text(it, fontSize = TvDesign.body, maxLines = 8, overflow = TextOverflow.Ellipsis) }
            if (item != null && item.canResume()) DetailButton("Start over", {
                onClose()
                onPlay(item.copy(progress = null, presentation = null))
            }, Modifier.focusRequester(focus))
            if (item != null && owner != null) {
                val on = item.progress?.watched != true
                val name = if (item.season == null) "" else " S${item.season}·E${item.episode ?: 0}"
                DetailButton("Mark$name " + if (on) "watched" else "unwatched", { change(on) { Api.setWatched(owner, item.id, on) } })
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    for ((value, label) in listOf(1 to "Like", -1 to "Not for me")) DetailButton((if (vote == value) "✓  " else "") + label, {
                        change { Api.vote(owner, item.id, if (vote == value) 0 else value) }
                    })
                }
            }
            if (failure.isNotEmpty()) Text(failure, color = TvMuted, fontSize = 13.sp)
            DetailButton("Close", onClose, if (item?.canResume() == true) Modifier else Modifier.focusRequester(focus))
        }
        LaunchedEffect(Unit) { focus.requestFocus() }
    }
}

/** A person: short biography, then what of theirs is in this library (OK opens it). */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun PersonScreen(p: Person, onMovie: (Item) -> Unit, onShow: (String) -> Unit) {
    var info by remember { mutableStateOf<PersonInfo?>(null) }
    var failed by remember { mutableStateOf(false) }
    LaunchedEffect(p.name) { runCatching { Api.person(p.name, p.id) }.onSuccess { info = it }.onFailure { failed = true } }
    val d = info
    if (d == null) { Box(Modifier.fillMaxSize().padding(48.dp)) { Text(if (failed) "Can't load ${p.name}." else "Loading…") }; return }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 32.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        item {
            Text(d.name, fontSize = 32.sp)
            val sub = listOfNotNull(d.born?.let { "Born $it" }, d.place).joinToString(" · ")
            if (sub.isNotEmpty()) Text(sub, fontSize = 13.sp, color = TvMuted)
            Text(d.bio.ifBlank { "No biography available." }, fontSize = 14.sp, maxLines = 6, color = TvMuted, modifier = Modifier.padding(top = 8.dp))
        }
        if (d.movies.isNotEmpty()) item {
            Text("Movies in your library", fontSize = 20.sp)
            LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.padding(top = 8.dp)) {
                items(d.movies, key = { it.id }) { m -> PosterCard(m.label, Api.image(m.poster)) { onMovie(m) } }
            }
        }
        if (d.shows.isNotEmpty()) item {
            Text("Shows in your library", fontSize = 20.sp)
            LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.padding(top = 8.dp)) {
                items(d.shows, key = { it.key }) { s -> PosterCard(s.title, Api.image(s.poster)) { onShow(s.key) } }
            }
        }
        if (d.movies.isEmpty() && d.shows.isEmpty()) item { Text("Nothing in your library yet.", color = TvMuted) }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun PosterCard(label: String, image: String?, onClick: () -> Unit) {
    Column(Modifier.width(130.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Card(onClick = onClick, modifier = Modifier.fillMaxWidth().aspectRatio(2f / 3f)) {
            coil.compose.AsyncImage(image, label, Modifier.fillMaxSize(), contentScale = androidx.compose.ui.layout.ContentScale.Crop)
        }
        Text(label, fontSize = 12.sp, maxLines = 2)
    }
}
