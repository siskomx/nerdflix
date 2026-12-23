package com.nerdflix.tv

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.font.FontWeight
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import kotlinx.coroutines.CancellationException

private val kidsRoutes = listOf("Home" to "Home", "Movies" to "Movies", "Shows" to "Series", "Search" to "Search")

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun KidsNavigation(tab: String, onTab: (String) -> Unit, onProfile: () -> Unit, selectedFocus: FocusRequester) {
    Row(Modifier.fillMaxWidth().height(TvDesign.header).padding(horizontal = TvDesign.gutter),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
        NerdflixBrand()
        Spacer(Modifier.weight(1f))
        kidsRoutes.forEach { (route, label) ->
            NavTab(label, route == tab, false, if (route == tab) Modifier.focusRequester(selectedFocus) else Modifier) {
                onTab(route)
            }
        }
        Pill("Switch profile", onClick = onProfile)
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun KidsScreen(
    onPlay: (Item) -> Unit,
    onShow: (String) -> Unit,
    onProfile: () -> Unit,
    onSignedOut: () -> Unit,
    onTab: (String) -> Unit,
    publish: Boolean = false,
) {
    val owner = remember { Api.mediaOwner("home", "") }
    val stateKey = owner.connection?.owner?.let { "kids/${it.serverId}/${it.profileId}" } ?: "kids"
    val profile = remember { Api.token }
    val tv = androidx.compose.ui.platform.LocalContext.current
    var home by remember { mutableStateOf(ScreenCache.get<Home>("home")) }
    var error by remember { mutableStateOf("") }
    var notice by remember { mutableStateOf("") }
    var attempts by remember { mutableIntStateOf(0) }
    LaunchedEffect(owner, attempts, publish) {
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
    val discovery = remember(home) {
        home?.let { feed ->
            (feed.lead + feed.rows.filterNot { it.key == "continueWatching" }.flatMap { it.items })
                .filter { it.type == "movie" || it.season != null }
                .distinctBy { it.showKey ?: "${it.title}/${it.year}" }
        }.orEmpty()
    }
    val shows = remember(home) { home?.rows.orEmpty().flatMap { it.shows }.distinctBy { it.key } }
    val spotlight = home?.let { feed ->
        discovery.firstOrNull { it.id == feed.spotlightId } ?: discovery.firstOrNull()
    }
    Box(Modifier.fillMaxSize().background(Color(0xFF101B2B))) {
        if (spotlight != null) CinematicBackdrop(spotlight.landscape(owner), Modifier.fillMaxWidth().height(400.dp))
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp)) {
            item("kids-header") {
                Row(Modifier.fillMaxWidth().height(TvDesign.header).padding(horizontal = TvDesign.gutter),
                    horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    NerdflixBrand()
                    Button(onClick = onProfile, contentPadding = PaddingValues(horizontal = 10.dp, vertical = 5.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            ProfileIllustration("Kids", child = true, modifier = Modifier.size(24.dp))
                            Text("Kids   ·   Switch profile", color = TvInk)
                        }
                    }
                }
            }
            if (spotlight != null) item("kids-hero") {
                HomeSpotlight(spotlight, owner, stateKey, onPlay, onPlay, onSignedOut, kids = true) { notice = it }
            }
            if (notice.isNotEmpty()) item { Text(notice, Modifier.padding(horizontal = TvDesign.gutter)) }
            if (home == null) item {
                Column(Modifier.padding(TvDesign.gutter), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(error.ifBlank { "Loading Kids…" })
                    if (error.isNotEmpty()) Pill("Retry") { attempts++ }
                }
            }
            else if (discovery.isNotEmpty() || shows.isNotEmpty()) item("kids-discovery") {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Meet your next favourite", Modifier.padding(horizontal = TvDesign.gutter),
                        fontSize = TvDesign.section, fontWeight = FontWeight.Bold)
                    LazyRow(contentPadding = PaddingValues(horizontal = TvDesign.gutter, vertical = 5.dp),
                        horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
                        items(discovery, key = { "media/${it.id}" }) { item ->
                            HomeCard(item.title, item.landscape(owner) ?: Api.image(item), stateKey, "media/${item.id}",
                                square = true, onPlay = { onPlay(item) }) {
                                val showKey = item.showKey
                                if (item.season != null && showKey != null) onShow(showKey) else onPlay(item)
                            }
                        }
                        items(shows.filterNot { show -> discovery.any { it.showKey == show.key || it.title == show.title } },
                            key = { "show/${it.key}" }) { show ->
                            HomeCard(show.title, owner.image(show.backdrop, "w780") ?: owner.image(show.poster),
                                stateKey, "show/${show.key}", square = true) { onShow(show.key) }
                        }
                    }
                }
            }
            else item { Text("No Kids titles yet.", Modifier.padding(horizontal = TvDesign.gutter), color = TvMuted) }
            item("kids-browse") {
                Row(Modifier.padding(horizontal = TvDesign.gutter), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    kidsRoutes.drop(1).forEach { (route, label) -> Pill(label) { onTab(route) } }
                }
            }
        }
    }
}

@Composable
internal fun ProfileIllustration(name: String, child: Boolean, modifier: Modifier = Modifier) {
    val shape = RoundedCornerShape(14)
    if (name.isBlank()) {
        Box(modifier.clip(shape).background(Color(0xFF283441)), contentAlignment = Alignment.Center) {
            Text(name.firstOrNull()?.uppercase() ?: "?", fontSize = 36.sp, color = Color.White)
        }
        return
    }
    val palette = (name.hashCode() and Int.MAX_VALUE) % 4
    val backgrounds = listOf(Color(0xFF008C9F), Color(0xFF7B3CB3), Color(0xFF3A61B0), Color(0xFFAC445E))
    val skin = listOf(Color(0xFFD79872), Color(0xFF9B573C), Color(0xFFBA785A), Color(0xFFF4BA8C))[palette]
    val hair = listOf(Color(0xFF553022), Color(0xFF241826), Color(0xFF25273D), Color(0xFF742F31))[palette]
    val background = if (child) Color(0xFFE88422) else backgrounds[palette]
    Canvas(modifier.clip(shape).background(Brush.radialGradient(listOf(background, background.copy(alpha = .55f))))) {
        scale(size.width / 100f, size.height / 100f, pivot = Offset.Zero) {
            fun oval(color: Color, x: Float, y: Float, w: Float, h: Float) =
                drawOval(color, Offset(x, y), Size(w, h))
            fun triangle(color: Color, a: Offset, b: Offset, c: Offset) {
                drawPath(Path().apply { moveTo(a.x, a.y); lineTo(b.x, b.y); lineTo(c.x, c.y); close() }, color)
            }
            val shadow = Color(0xFF241E2A)
            val cream = Color(0xFFFFE3AC)
            drawCircle(Color.White.copy(alpha = .13f), 37f, Offset(49f, 47f))
            if (child) {
                val orange = Color(0xFFBD481E)
                oval(Color(0xFF1D6370), 12f, 75f, 76f, 52f)
                triangle(orange, Offset(13f, 16f), Offset(20f, 58f), Offset(45f, 42f))
                triangle(orange, Offset(87f, 16f), Offset(55f, 42f), Offset(80f, 58f))
                triangle(cream, Offset(20f, 27f), Offset(25f, 55f), Offset(38f, 43f))
                triangle(cream, Offset(80f, 27f), Offset(62f, 43f), Offset(75f, 55f))
                oval(orange, 16f, 36f, 68f, 44f)
                oval(cream, 16f, 56f, 40f, 24f)
                oval(cream, 44f, 56f, 40f, 24f)
                oval(shadow, 43f, 64f, 14f, 9f)
            } else {
                oval(hair, 20f, 17f, 60f, 66f)
                oval(Color(0xFFE8AE63), 10f, 74f, 80f, 54f)
                oval(skin, 40f, 64f, 20f, 24f)
                oval(skin, 25f, 29f, 50f, 48f)
                oval(hair, 22f, 19f, 41f, 22f)
                oval(hair, 50f, 21f, 26f, 19f)
                if (palette % 2 == 0) {
                    drawCircle(shadow, 10f, Offset(37f, 51f), style = Stroke(2f))
                    drawCircle(shadow, 10f, Offset(63f, 51f), style = Stroke(2f))
                    drawLine(shadow, Offset(46f, 49f), Offset(54f, 49f), 2f)
                }
                drawArc(shadow, 5f, 170f, false, Offset(42f, 57f), Size(16f, 12f), style = Stroke(2f))
            }
            drawCircle(shadow, 3.6f, Offset(37f, 52f))
            drawCircle(shadow, 3.6f, Offset(63f, 52f))
            drawCircle(Color.White, 1.25f, Offset(38f, 51f))
            drawCircle(Color.White, 1.25f, Offset(64f, 51f))
        }
    }
}
