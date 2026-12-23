package com.nerdflix.tv

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.focusGroup
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.font.FontFamily
import androidx.tv.material3.CardDefaults
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.ButtonDefaults
import androidx.compose.foundation.lazy.LazyListState
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import coil.compose.AsyncImage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay

private val homeStates = mutableMapOf<String, LazyListState>() // Back restores the profile's own rail
private val rowStates = mutableMapOf<String, LazyListState>() // each rail's own scroll, same reason

/** Browse the current profile with a spotlight and independently scrolling rails. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun HomeScreen(
    onPlay: (Item) -> Unit,
    onShow: (String) -> Unit,
    onExtra: (ContinueExtra, Api.PlaybackOwner) -> Unit,
    onLibraries: () -> Unit,
    onDevice: () -> Unit,
    onSignedOut: () -> Unit,
    onMovie: (Item) -> Unit = onPlay,
    coverflow: Boolean = false,
    publish: Boolean = false,
) {
    val owner = remember { Api.mediaOwner("home", "") }
    val stateKey = owner.connection?.owner?.let { "home/${it.serverId}/${it.profileId}" } ?: "home"
    val profile = remember { Api.token }
    val tv = androidx.compose.ui.platform.LocalContext.current
    var home by remember { mutableStateOf(ScreenCache.get<Home>("home")) }
    var error by remember { mutableStateOf("") }
    var notice by remember { mutableStateOf("") }
    var reload by remember { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()
    val pending = remember { mutableSetOf<String>() }

    fun dismiss(key: String, remove: suspend () -> Unit) {
        if (!pending.add(key)) return
        scope.launch {
            try {
                remove()
                reload++
                notice = "Removed from Continue"
            } catch (e: CancellationException) {
                throw e
            } catch (_: Api.Unauthorized) {
                onSignedOut()
            } catch (_: Exception) {
                notice = "Couldn't remove from Continue"
            } finally {
                pending.remove(key)
            }
        }
    }

    LaunchedEffect(reload, publish) {
        error = ""
        try {
            val loaded = Api.home(owner)
            home = loaded
            ScreenCache.put("home", loaded, profile)
            if (publish) WatchNext.show(tv, owner, loaded.rows.firstOrNull { it.key == "continueWatching" }?.items.orEmpty())
        }
        catch (e: CancellationException) { throw e }
        catch (_: Api.Unauthorized) { onSignedOut() }
        catch (e: Exception) { error = loadFailureMessage(e) }
    }
    val h = home
    if (h == null && error.isEmpty()) { Skeleton(); return }
    if (h == null) {
        Problem(error, onLibraries, onDevice) { error = ""; reload++ }
        return
    }
    val continued = h.rows.firstOrNull { it.key == "continueWatching" }
    val continuedIds = continued?.items.orEmpty().mapTo(mutableSetOf()) { it.id }
    val initial = h.rows.asSequence().flatMap { it.items.asSequence() }.firstOrNull { it.id == h.spotlightId }
        ?: h.lead.firstOrNull { it.id !in continuedIds } ?: h.lead.firstOrNull()
    var preview by remember(stateKey) { mutableStateOf<Item?>(null) }
    var settled by remember(stateKey) { mutableStateOf<Item?>(null) }
    LaunchedEffect(preview) {
        if (preview != null) delay(220)
        settled = preview
    }
    val spotlight = settled ?: initial
    val listState = homeStates.getOrPut(stateKey) { LazyListState() }
    val rows = if (continued == null) h.rows else listOf(continued) + h.rows.filterNot { it == continued }
    fun open(item: Item) {
        if (item.opensDetails()) onMovie(item) else onPlay(item)
    }

    Box(Modifier.fillMaxSize()) {
        if (!coverflow && spotlight != null && listState.firstVisibleItemIndex == 0) {
            CinematicBackdrop(spotlight.landscape(owner), Modifier.fillMaxWidth().offset(y = -TvDesign.header).height(390.dp))
        }
        LazyColumn(Modifier.fillMaxSize(), listState, verticalArrangement = Arrangement.spacedBy(20.dp),
            contentPadding = PaddingValues(top = 12.dp, bottom = 26.dp)) {
        val lead = h.lead
        if (coverflow && lead.isNotEmpty()) item("spotlight") {
            Coverflow(lead.map { m ->
                CoverItem("h${m.id}", m.label, m.homeFacts(), Api.image(m), onPlay = { onPlay(m) }, onOpen = { open(m) })
            }, stateKey, coverHeight = 130.dp)
        } else if (spotlight != null) item("spotlight") {
            HomeSpotlight(spotlight, owner, stateKey, onPlay, onMovie, onSignedOut) { notice = it }
        }
        if (notice.isNotEmpty()) item { Text(notice, Modifier.padding(horizontal = TvDesign.gutter)) }
        if (error.isNotEmpty()) item {
            Row(Modifier.padding(horizontal = TvDesign.gutter), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(error, color = TvMuted)
                Button(onClick = { reload++ }) { Text("Retry") }
            }
        }
        if (h.rows.isEmpty()) item { Text("Nothing here yet. Scan your library in the web app.", Modifier.padding(horizontal = TvDesign.gutter)) }
        items(rows, key = { it.key }) { row ->
            val landscape = row.key == "continueWatching"
            val filtered = if (landscape || coverflow || row.items.size <= 1) row.items
                else row.items.filterNot { it.id == initial?.id }
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(if (landscape) "Continue Watching" else row.title,
                    Modifier.padding(horizontal = TvDesign.gutter), fontSize = TvDesign.section, fontWeight = FontWeight.Bold)
                LazyRow(state = rowStates.getOrPut("$stateKey/${row.key}") { LazyListState() },
                    contentPadding = PaddingValues(horizontal = TvDesign.gutter, vertical = 5.dp),
                    horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
                    items(row.shows, key = { "show/${it.key}" }) {
                        HomeCard(it.title, owner.image(it.poster), stateKey, "${row.key}/show/${it.key}") { onShow(it.key) }
                    }
                    items(filtered, key = { "media/${it.id}" }) { item ->
                        val remove: (() -> Unit)? = if (landscape && !item.nextUp) {
                            { dismiss("media/" + item.id) { Api.dismissHistory(Api.playbackOwner(item), item.id) } }
                        } else null
                        HomeCard(if (landscape) item.title else item.label,
                            if (landscape) item.landscape(owner) else Api.image(item),
                            stateKey, "${row.key}/media/${item.id}",
                            if (landscape) item.episodeLabel() ?: if (item.type == "movie") "Movie" else "" else item.homeFacts(),
                            landscape, if (landscape) item.homeProgress() else null,
                            if (landscape) item.continueLabel() else null, remove,
                            onPlay = { onPlay(item) },
                            onFocus = { focused ->
                                if (focused) preview = item
                                else if (preview == item) preview = null
                            }) { open(item) }
                    }
                    items(row.extras, key = { "extra/${it.key}" }) { extra ->
                        HomeCard(extra.title, null, stateKey, "${row.key}/extra/${extra.key}", extra.sub,
                            landscape, extra.pct.toFloat().coerceIn(0f, 1f),
                            onDismiss = { dismiss(extra.key) { Api.dismissContinue(owner, extra) } }) { onExtra(extra, owner) }
                    }
                }
            }
        }
        }
    }
}

internal fun Item.landscape(owner: Api.PlaybackOwner = Api.playbackOwner(this)): String? =
    (if (source != null) Api.playbackOwner(this) else owner).image(backdrop, "w1280")

internal fun Item.homeProgress(): Float? {
    presentation?.progressPercent?.let { return (it / 100f).coerceIn(0f, 1f) }
    val state = progress ?: return null
    val length = state.duration.takeIf { it > 0 } ?: duration?.takeIf { it > 0 } ?: return null
    return (state.pos / length).toFloat().coerceIn(0f, 1f)
}

private fun Item.episodeLabel() = season?.let { "S$it E${episode ?: 0}" }

internal fun Item.continueLabel(): String? {
    if (presentation?.action == "next" || nextUp) return "Next episode"
    presentation?.remainingMinutes?.takeIf { it > 0 }?.let { return "$it min left" }
    val state = progress ?: return null
    val length = state.duration.takeIf { it > 0 } ?: duration?.takeIf { it > 0 } ?: return null
    return kotlin.math.ceil((length - state.pos) / 60).toInt().takeIf { it > 0 }?.let { "$it min left" }
}

private fun Item.homeFacts() = listOfNotNull(episodeLabel(), year?.toString(),
    continueLabel(), durationLabel()?.takeIf { progress?.resumable != true && !nextUp },
    certification?.takeIf { it.isNotBlank() }, resolution?.takeIf { it.isNotBlank() }).joinToString("  ·  ")

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun CinematicBackdrop(image: String?, modifier: Modifier = Modifier) {
    val scheme = MaterialTheme.colorScheme
    Box(modifier.background(Brush.horizontalGradient(listOf(scheme.background, scheme.surfaceVariant)))) {
        if (image != null) AsyncImage(image, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop,
            alignment = Alignment.TopEnd)
        Box(Modifier.fillMaxSize().background(Brush.horizontalGradient(
            0f to scheme.background, 0.33f to scheme.background.copy(alpha = .81f),
            .68f to scheme.background.copy(alpha = .08f), 1f to scheme.background.copy(alpha = .04f))))
        Box(Modifier.fillMaxSize().background(Brush.verticalGradient(
            0f to scheme.background.copy(alpha = .78f), .24f to Color.Transparent, .52f to Color.Transparent, 1f to scheme.background)))
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun HomeSpotlight(item: Item, owner: Api.PlaybackOwner, stateKey: String,
    onPlay: (Item) -> Unit, onMovie: (Item) -> Unit, onSignedOut: () -> Unit, kids: Boolean = false, onNotice: (String) -> Unit) {
    val mediaOwner = if (item.source == null) owner else Api.playbackOwner(item)
    val scope = rememberCoroutineScope()
    val overrides = remember(stateKey) { mutableStateMapOf<Int, Boolean>() }
    var pending by remember(stateKey) { mutableStateOf(false) }
    val watchlisted = overrides[item.id] ?: item.watchlist
    val resume = item.presentation?.action == "resume" || item.progress?.resumable == true
    val primary = remember { FocusRequester() }
    Column(Modifier.fillMaxWidth().heightIn(min = 252.dp).padding(horizontal = TvDesign.gutter, vertical = 12.dp),
        verticalArrangement = Arrangement.Bottom) {
        val titleSize = when {
            kids || item.title.length > 24 -> TvDesign.title
            item.title.length > 12 -> 53.sp
            else -> 76.sp
        }
        if (kids) Text("KIDS", color = TvMuted, fontSize = 12.sp, letterSpacing = 2.sp, fontWeight = FontWeight.Bold)
        Text(if (kids) item.title else item.title.uppercase(), Modifier.fillMaxWidth(.6f),
            fontSize = titleSize, lineHeight = titleSize, letterSpacing = if (kids) (-1).sp else 1.sp,
            fontFamily = if (kids) FontFamily.SansSerif else tvHeroFont, fontWeight = FontWeight.Black, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Spacer(Modifier.height(8.dp))
        HeroFacts(listOfNotNull(item.episodeLabel(), item.year?.toString(), item.continueLabel(),
            item.durationLabel()?.takeIf { !resume && !item.nextUp }, item.genres.firstOrNull()),
            item.certification, item.resolution)
        if (!item.overview.isNullOrBlank()) {
            Spacer(Modifier.height(10.dp))
            Text(item.overview, Modifier.fillMaxWidth(.48f), fontSize = 15.sp,
                lineHeight = 21.sp, maxLines = 2, overflow = TextOverflow.Ellipsis,
                style = TextStyle(lineBreak = LineBreak.Paragraph))
        }
        Spacer(Modifier.height(16.dp))
        Row(Modifier.focusProperties {
            onEnter = { if (requestedFocusDirection == FocusDirection.Down) primary.requestFocus() }
        }.focusGroup(), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            Button(onClick = { FocusMemory.remember(stateKey, "hero/play"); onPlay(item) },
                modifier = Modifier.focusRequester(primary).then(FocusMemory.modifier(stateKey, "hero/play")),
                colors = ButtonDefaults.colors(containerColor = MaterialTheme.colorScheme.onBackground,
                    contentColor = MaterialTheme.colorScheme.background)) {
                Text(if (resume) "▶  Resume" else if ((item.presentation?.action == "next" || item.nextUp)) "▶  Next episode" else "▶  Play")
            }
            if (item.type == "movie") {
                if (!kids) Button(onClick = { FocusMemory.remember(stateKey, "hero/details"); onMovie(item) },
                    modifier = FocusMemory.modifier(stateKey, "hero/details")) { Text("ⓘ  Details") }
                Button(onClick = {
                    if (!pending) {
                        pending = true
                        scope.launch {
                            try {
                                Api.setWatchlist(mediaOwner, item.id, !watchlisted)
                                overrides[item.id] = !watchlisted
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Api.Unauthorized) {
                                onSignedOut()
                            } catch (_: Exception) {
                                onNotice("Couldn't update Watchlist")
                            } finally {
                                pending = false
                            }
                        }
                    }
                }, modifier = Modifier.size(40.dp).semantics {
                    contentDescription = if (watchlisted) "Remove from Watchlist" else "Add to Watchlist"
                }, shape = androidx.compose.foundation.shape.CircleShape, contentPadding = PaddingValues(0.dp)) {
                    Text(if (watchlisted) "✓" else "+", fontSize = 22.sp)
                }
            }
        }
    }
}

internal val tvHeroFont = FontFamily(android.graphics.Typeface.create("sans-serif-condensed", android.graphics.Typeface.BOLD))

@Composable
internal fun HeroFacts(facts: List<String>, certification: String? = null, resolution: String? = null) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        val text = facts.filter { it.isNotBlank() }.joinToString("  ·  ")
        if (text.isNotEmpty()) Text(text, Modifier.weight(1f, fill = false), color = TvMuted,
            fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        listOfNotNull(certification, resolution?.let { if (it == "2160p") "4K" else it })
            .filter { it.isNotBlank() }.forEach { label ->
                Text(label, Modifier.border(1.dp, TvMuted.copy(alpha = .75f), RoundedCornerShape(3.dp))
                    .padding(horizontal = 5.dp, vertical = 1.dp), color = TvInk,
                    fontWeight = FontWeight.Bold, fontSize = 10.sp, maxLines = 1)
            }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun HomeProgress(fraction: Float, modifier: Modifier = Modifier) {
    val accent = MaterialTheme.colorScheme.primary
    val shape = androidx.compose.foundation.shape.RoundedCornerShape(50)
    Box(modifier.height(3.dp).background(Color.White.copy(alpha = .36f), shape)) {
        Spacer(Modifier.fillMaxWidth(fraction.coerceIn(0f, 1f)).fillMaxHeight().background(accent, shape))
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun CatalogArt(label: String, url: String?, modifier: Modifier = Modifier) {
    val scheme = MaterialTheme.colorScheme
    Box(modifier.background(Brush.linearGradient(listOf(scheme.surfaceVariant, scheme.surface))),
        contentAlignment = Alignment.Center) {
        Text(label, color = scheme.onSurface, modifier = Modifier.padding(12.dp), maxLines = 3,
            overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold)
        if (url != null) {
            var ready by remember(url) { mutableStateOf(false) }
            AsyncImage(url, null, Modifier.fillMaxSize().background(if (ready) scheme.surface else Color.Transparent),
                contentScale = ContentScale.Crop, onSuccess = { ready = true })
        }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun HomeCard(label: String, art: String?, stateKey: String, memoryKey: String, facts: String = "",
    landscape: Boolean = false, progress: Float? = null, badge: String? = null,
    onDismiss: (() -> Unit)? = null, onPlay: (() -> Unit)? = null, onFocus: (Boolean) -> Unit = {},
    square: Boolean = false, width: Dp? = if (landscape) 200.dp else 134.dp, onClick: () -> Unit) {
    val playKey = if (onPlay == null) Modifier else Modifier.onPreviewKeyEvent { event ->
        if (event.key != Key.MediaPlay && event.key != Key.MediaPlayPause) false else {
            if (event.type == KeyEventType.KeyUp) {
                FocusMemory.remember(stateKey, memoryKey)
                onPlay()
            }
            true
        }
    }
    val actions = if (onDismiss == null) playKey else playKey
        .onPreviewKeyEvent { event ->
            if (event.key != Key.Menu) false else {
                if (event.type == KeyEventType.KeyUp) onDismiss()
                true
            }
        }
        .semantics { customActions = listOf(CustomAccessibilityAction("Remove from Continue") { onDismiss(); true }) }
    Column(if (width != null) Modifier.width(width) else Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Card(onClick = { FocusMemory.remember(stateKey, memoryKey); onClick() },
            scale = CardDefaults.scale(focusedScale = 1.02f),
            modifier = FocusMemory.modifier(stateKey, memoryKey).then(actions)
                .onFocusChanged { onFocus(it.hasFocus) }.fillMaxWidth().aspectRatio(if (square) 1f else if (landscape) 1.92f else 2f / 3f)) {
            Box(Modifier.fillMaxSize()) {
                CatalogArt(label, art, Modifier.fillMaxSize())
                if (badge != null || progress != null) {
                    Column(Modifier.align(Alignment.BottomCenter).fillMaxWidth()
                        .background(Brush.verticalGradient(listOf(Color.Transparent, Color.Black.copy(alpha = .9f))))
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                        horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (badge != null) Text(badge, fontSize = 11.sp, color = Color.White, fontWeight = FontWeight.SemiBold)
                        if (progress != null) HomeProgress(progress, Modifier.fillMaxWidth())
                    }
                }
            }
        }
        Text(label, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold)
        if (facts.isNotEmpty()) Text(facts, fontSize = 11.sp, color = TvMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}
