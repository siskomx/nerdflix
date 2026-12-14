package com.nerdflix.tv

import kotlinx.coroutines.launch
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

/** One show: a row of episodes per season; OK on an episode plays it (Back returns to Home). */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun ShowScreen(key: String, onPlay: (Item) -> Unit, onPerson: (Person) -> Unit) {
    var detail by remember { mutableStateOf<ShowDetail?>(null) }
    var error by remember { mutableStateOf("") }
    LaunchedEffect(key) { try { detail = Api.show(key) } catch (e: Exception) { error = "Can't load this show (${e.message})." } }
    var tab by remember { mutableIntStateOf(-1) }
    val d = detail
    if (d != null && tab < 0) tab = d.seasons.firstOrNull()?.season ?: 0
    if (d == null) { Box(Modifier.fillMaxSize().padding(48.dp)) { Text(error.ifEmpty { "Loading…" }) }; return }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 32.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
        item {
            Text(d.title, fontSize = 32.sp)
            if (!d.overview.isNullOrBlank()) Text(d.overview, fontSize = 14.sp, maxLines = 3, color = TvMuted, modifier = Modifier.padding(top = 8.dp))
            showTarget(d.seasons)?.let { t -> Button(onClick = { onPlay(t.episode) }, modifier = Modifier.padding(top = 12.dp)) { Text("${t.action}  S${t.episode.season}·E${t.episode.episode}") } }
        }
        item { CastCrew(d.meta, onPerson) }
        if (d.seasons.size > 1) item {
            LazyRow(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                items(d.seasons, key = { it.season }) { s ->
                    Button(onClick = { tab = s.season }, colors = androidx.tv.material3.ButtonDefaults.colors(containerColor = if (tab == s.season) Color(0xFFD32F42) else Color(0xFF2A2A2A), contentColor = Color.White)) { Text("Season ${s.season}") }
                }
            }
        }
        items(d.seasons.filter { d.seasons.size < 2 || it.season == tab }, key = { it.season }) { s ->
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (d.seasons.size < 2) Text("Season ${s.season}", fontSize = 20.sp)
                LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    items(s.episodes, key = { it.id }) { e ->
                        Card(onClick = { onPlay(e) }, modifier = Modifier.width(200.dp).height(90.dp)) {
                            Column(Modifier.padding(12.dp)) {
                                Text("E${e.episode}", fontSize = 14.sp, color = Color(0xFFD32F42))
                                Text(e.title, fontSize = 14.sp, maxLines = 2)
                            }
                        }
                    }
                }
            }
        }
    }
}

/** Cast and crew rows of round photos (TMDB profile images); a person without a photo shows their initial. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun CastCrew(m: Meta?, onPerson: (Person) -> Unit) {
    if (m == null) return
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        for ((title, list) in listOf("Cast" to m.cast, "Crew" to m.crew)) if (list.isNotEmpty()) {
            Text(title, fontSize = 20.sp)
            LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                items(list.size) { i ->
                    val p = list[i]
                    Card(onClick = { onPerson(p) }, modifier = Modifier.width(120.dp)) {
                        Column(Modifier.padding(8.dp), horizontalAlignment = androidx.compose.ui.Alignment.CenterHorizontally) {
                            Box(Modifier.size(84.dp).clip(androidx.compose.foundation.shape.CircleShape).background(Color(0xFF333333)), contentAlignment = androidx.compose.ui.Alignment.Center) {
                                Text(p.name.take(1), fontSize = 28.sp, color = Color(0xFF888888))
                                if (p.photo != null) coil.compose.AsyncImage(Api.image(p.photo, "w185"), p.name, Modifier.fillMaxSize(), contentScale = androidx.compose.ui.layout.ContentScale.Crop)
                            }
                            Text(p.name, fontSize = 12.sp, maxLines = 2, modifier = Modifier.padding(top = 6.dp))
                            if (p.role.isNotBlank()) Text(p.role, fontSize = 11.sp, maxLines = 1, color = TvMuted)
                        }
                    }
                }
            }
        }
    }
}

/** A movie's page: summary, Play, cast and crew. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun MovieScreen(item: Item, onPlay: (Item) -> Unit, onPerson: (Person) -> Unit, onMovie: (Item) -> Unit = {}) {
    val owner = remember(item) { Api.playbackOwner(item) }
    val scope = rememberCoroutineScope()
    var listed by remember(owner) { mutableStateOf<Boolean?>(null) } // null until the server says
    LaunchedEffect(owner) { listed = runCatching { Api.inWatchlist(owner, item.id) }.getOrNull() }
    var d by remember(owner) { mutableStateOf<MovieDetail?>(null) }
    LaunchedEffect(owner) {
        d = runCatching { Api.movie(item.id, owner.takeIf { item.source != null }) }.getOrNull()
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 32.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
        (d?.backdrop ?: item.backdrop)?.let { b -> item {
            Box(Modifier.fillMaxWidth().height(200.dp)) {
                val image = if (item.source == null) Api.image(b, "w1280") else owner.image(b, "w1280")
                coil.compose.AsyncImage(image, null, Modifier.fillMaxSize(), contentScale = androidx.compose.ui.layout.ContentScale.Crop)
                Box(Modifier.fillMaxSize().background(androidx.compose.ui.graphics.Brush.verticalGradient(listOf(Color.Transparent, Color(0xFF101010)))))
            }
        } }
        item {
            Text(item.title + (item.year?.let { "  ($it)" } ?: ""), fontSize = 32.sp)
            val facts = listOfNotNull(item.rating?.takeIf { it > 0 }?.let { "★ %.1f".format(it) }, item.certification?.ifBlank { null }, item.duration?.takeIf { it > 0 }?.let { "${(it / 60).toInt()} min" })
            if (facts.isNotEmpty()) Text(facts.joinToString("  ·  "), fontSize = 13.sp, color = TvMuted)
            val ov = d?.overview ?: item.overview
            if (!ov.isNullOrBlank()) Text(ov, fontSize = 14.sp, maxLines = 5, color = TvMuted, modifier = Modifier.padding(top = 8.dp))
            Row(Modifier.padding(top = 12.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Button(onClick = { onPlay(item) }) { Text(if (item.progress?.resumable == true) "Resume" else "Play") }
                listed?.let { on -> Button(onClick = {
                    listed = !on
                    scope.launch { runCatching { Api.setWatchlist(owner, item.id, !on) }.onFailure { listed = on } }
                }) { Text(if (on) "✓ In watchlist" else "+ Watchlist") } }
            }
        }
        item { CastCrew(d?.meta, onPerson) }
        d?.similar?.takeIf { it.isNotEmpty() }?.let { sim -> item {
            Text("More like this", fontSize = 20.sp)
            LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.padding(top = 8.dp)) {
                items(sim, key = { it.id }) { m ->
                    val related = owner.item(m)
                    PosterCard(related.label, Api.image(related)) { onMovie(related) }
                }
            }
        } }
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
