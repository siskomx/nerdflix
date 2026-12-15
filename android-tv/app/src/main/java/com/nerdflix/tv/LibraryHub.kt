package com.nerdflix.tv

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.CardDefaults
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Text
import kotlinx.coroutines.CancellationException

private val libraryHubStates = mutableMapOf<String, LazyListState>()

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun LibraryHub(onTab: (String) -> Unit, onLibraries: () -> Unit, onCombine: () -> Unit,
    onSelect: (String) -> Unit, onLocal: (() -> Unit)?, onDevice: () -> Unit,
    onConnect: () -> Unit, onMovie: (Item) -> Unit, onPlay: (Item) -> Unit) {
    val owner = remember { Api.mediaOwner("home", "") }
    val profile = owner.connection?.owner
    val stateKey = profile?.let { "library/${it.serverId}/${it.profileId}" } ?: "library"
    val servers = Api.servers()
    val selected = Api.selectedServer()?.id
    var continuing by remember(owner) { mutableStateOf(emptyList<Item>()) }
    var saved by remember(owner) { mutableStateOf(emptyList<Item>()) }
    var failure by remember(owner) { mutableStateOf(false) }
    var revision by remember(owner) { mutableIntStateOf(0) }
    var shortcuts by remember { mutableStateOf(false) }

    LaunchedEffect(owner, revision) {
        try {
            continuing = Api.home(owner).rows.firstOrNull { it.key == "continueWatching" }?.items.orEmpty()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            failure = true
        }
    }
    LaunchedEffect(owner, revision) {
        try {
            saved = Api.items("/api/watchlist")
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            failure = true
        }
    }

    LazyColumn(Modifier.fillMaxSize(), state = libraryHubStates.getOrPut(stateKey) { LazyListState() },
        contentPadding = PaddingValues(vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        item("title") {
            Row(Modifier.fillMaxWidth().padding(horizontal = TvDesign.gutter), verticalAlignment = Alignment.CenterVertically) {
                Text("My Library", Modifier.weight(1f), fontSize = TvDesign.title, fontWeight = FontWeight.Bold)
                Pill("Manage", onClick = onLibraries)
            }
        }
        item("shortcuts") {
            LazyRow(contentPadding = PaddingValues(horizontal = TvDesign.gutter, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                item { Pill("All libraries", onClick = onCombine) }
                item { Pill("Watchlist") { onTab("Watchlist") } }
                item { Pill("History") { onTab("History") } }
                item { Pill("Music") { onTab("Music") } }
                item { Pill("Books") { onTab("Books") } }
                item { Pill("Photos") { onTab("Photos") } }
                item { Pill("Games") { onTab("Games") } }
                item { Pill("Browser") { onTab("Browser") } }
                item { Pill("More") { shortcuts = true } }
            }
        }
        item("sources") {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(Modifier.fillMaxWidth().padding(horizontal = TvDesign.gutter), verticalAlignment = Alignment.CenterVertically) {
                    Text("Your sources", Modifier.weight(1f), fontSize = TvDesign.section, fontWeight = FontWeight.Bold)
                    if (servers.isNotEmpty()) {
                        Text("${servers.size} saved ${if (servers.size == 1) "library" else "libraries"}",
                            fontSize = TvDesign.caption, color = TvMuted)
                    }
                }
                LazyRow(contentPadding = PaddingValues(horizontal = TvDesign.gutter, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
                    items(servers, key = { "server/${it.id}" }) { server ->
                        LibrarySourceTile(server.label, when {
                            server.id == selected -> "Current library"
                            server.local -> "On this TV"
                            else -> "Paired library"
                        }, "▤") { if (server.local) (onLocal ?: onLibraries)() else onSelect(server.id) }
                    }
                    item("device") { LibrarySourceTile("This TV & USB", "Local files", "▣", onDevice) }
                    item("pair") { LibrarySourceTile("Connect library", "Pair another server", "+", onConnect) }
                }
            }
        }
        if (continuing.isNotEmpty()) item("continue") {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Continue Watching" + (servers.firstOrNull { it.id == selected }?.let { "  ·  " + it.label } ?: ""), Modifier.padding(horizontal = TvDesign.gutter),
                    fontSize = TvDesign.section, fontWeight = FontWeight.Bold)
                LazyRow(state = libraryHubStates.getOrPut("$stateKey/continue") { LazyListState() },
                    contentPadding = PaddingValues(horizontal = TvDesign.gutter, vertical = 5.dp),
                    horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
                    items(continuing, key = { it.id }) { item ->
                        HomeCard(item.title, item.landscape(owner), stateKey, "continue/${item.id}",
                            facts = listOfNotNull(item.season?.let { "S$it E${item.episode}" }, item.continueLabel()).joinToString(" · "),
                            landscape = true, progress = item.homeProgress()) { onPlay(item) }
                    }
                }
            }
        }
        if (saved.isNotEmpty()) item("watchlist") {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Saved for later" + (servers.firstOrNull { it.id == selected }?.let { "  ·  " + it.label } ?: ""), Modifier.padding(horizontal = TvDesign.gutter),
                    fontSize = TvDesign.section, fontWeight = FontWeight.Bold)
                LazyRow(state = libraryHubStates.getOrPut("$stateKey/watchlist") { LazyListState() },
                    contentPadding = PaddingValues(horizontal = TvDesign.gutter, vertical = 5.dp),
                    horizontalArrangement = Arrangement.spacedBy(TvDesign.gap)) {
                    items(saved, key = { it.id }) { item ->
                        HomeCard(item.label, Api.image(item), stateKey, "saved/${item.id}", onPlay = { onPlay(item) }) {
                            if (item.opensDetails()) onMovie(item) else onPlay(item)
                        }
                    }
                }
            }
        }
        if (failure) item("retry") {
            Row(Modifier.padding(horizontal = TvDesign.gutter), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Some library titles couldn’t load.", color = TvMuted)
                Pill("Retry") { failure = false; revision++ }
            }
        }
    }
    if (shortcuts) {
        PickerDialog("More library shortcuts", listOf("Web" to "Web", "Collections" to "Collections",
            "YouTube" to "YouTube", "Podcasts" to "Podcasts", "Playlists" to "Playlists",
            "Radio" to "Radio", "Music videos" to "Music videos", "Home videos" to "Home videos",
            "Device" to "This TV & USB"), "", onDismiss = { shortcuts = false }) { destination ->
            shortcuts = false
            if (destination == "Device") onDevice() else onTab(destination)
        }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun LibrarySourceTile(label: String, subtitle: String, glyph: String, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    Card(onClick, Modifier.width(207.dp), scale = CardDefaults.scale(focusedScale = 1.02f)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 58.dp).background(scheme.surface).padding(10.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Box(Modifier.size(34.dp).background(scheme.surfaceVariant, RoundedCornerShape(TvDesign.radius)),
                contentAlignment = Alignment.Center) {
                Text(glyph, fontSize = 20.sp, color = scheme.onSurfaceVariant)
            }
            Column {
                Text(label, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(subtitle, fontSize = 11.sp, color = TvMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}
