package com.nerdflix.tv

import androidx.compose.animation.Crossfade
import androidx.compose.foundation.background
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
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.CardDefaults
import androidx.tv.material3.Glow
import androidx.compose.foundation.lazy.LazyListState
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import coil.compose.AsyncImage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

private val homeStates = mutableMapOf<String, LazyListState>() // Back restores the profile's own rail
private val rowStates = mutableMapOf<String, LazyListState>() // each rail's own scroll, same reason

/** Rails of posters; the D-pad moves between cards, OK plays. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun HomeScreen(onPlay: (Item) -> Unit, onShow: (String) -> Unit, onExtra: (ContinueExtra, Api.PlaybackOwner) -> Unit, onSignedOut: () -> Unit = {}) {
    val owner = remember { Api.mediaOwner("home", "") }
    val stateKey = owner.connection?.owner?.let { "home/${it.serverId}/${it.profileId}" } ?: "home"
    var home by remember { mutableStateOf<Home?>(null) }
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

    LaunchedEffect(reload) {
        try { home = Api.home(owner) }
        catch (e: CancellationException) { throw e }
        catch (e: Api.Unauthorized) { onSignedOut() }
        catch (e: Exception) { error = "Can't load the library (${e.message})." }
    }
    val h = home
    if (h == null && error.isEmpty()) { Skeleton(); return }
    if (h == null) { Box(Modifier.fillMaxSize().padding(48.dp)) { Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text(error)
        Button(onClick = { Api.onChangeServer?.invoke() }) { Text("Change server address") }
    } }; return }
    LazyColumn(Modifier.fillMaxSize(), homeStates.getOrPut(stateKey) { LazyListState() }, contentPadding = PaddingValues(horizontal = 48.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(24.dp)) {
        val lead = h.lead
        if (lead.isNotEmpty()) item {
            Coverflow(lead.map { m -> CoverItem("h${m.id}", m.label, listOfNotNull(m.year?.toString(), m.rating?.takeIf { it > 0 }?.let { "★ %.1f".format(it) }, m.duration?.takeIf { it > 0 }?.let { "${(it / 60).toInt()} min" }).joinToString(" · "), Api.image(m), onPlay = { onPlay(m) }) }, stateKey)
        }
        if (notice.isNotEmpty()) item { Text(notice) }
        if (h.rows.isEmpty()) item { Text("Nothing here yet. Scan your library in the web app.") }
        items(h.rows, key = { it.key }) { row ->
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(row.title, fontSize = 22.sp)
                LazyRow(state = rowStates.getOrPut("$stateKey/${row.key}") { LazyListState() }, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    items(row.shows, key = { it.key }) {
                        val image = if (owner.connection == null) Api.image(it.poster) else owner.image(it.poster)
                        Poster(it.title, image, stateKey, "${row.key}/${it.key}") { onShow(it.key) }
                    }
                    items(row.items, key = { it.id }) { item ->
                        val facts = listOfNotNull(item.year?.toString(), item.rating?.takeIf { it > 0 }?.let { "★ %.1f".format(it) },
                            item.duration?.takeIf { it > 0 }?.let { (it / 60).toInt().toString() + " min" }).joinToString(" · ")
                        val remove: (() -> Unit)? = if (row.key == "continueWatching" && !item.nextUp) {
                            { dismiss("media/" + item.id) { Api.dismissHistory(owner, item.id) } }
                        } else null
                        Poster(item.label, Api.image(item), stateKey, row.key + "/" + item.id, facts, onDismiss = remove) { onPlay(item) }
                    }
                    items(row.extras, key = { it.key }) { extra ->
                        val progress = (extra.pct.coerceIn(0.0, 1.0) * 100).toInt()
                        Poster(extra.title, null, stateKey, row.key + "/" + extra.key, extra.sub + " · $progress%",
                            onDismiss = { dismiss(extra.key) { Api.dismissContinue(owner, extra) } }) { onExtra(extra, owner) }
                    }
                }
            }
        }

    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun Poster(label: String, poster: String?, stateKey: String, memoryKey: String, facts: String = "", onDismiss: (() -> Unit)? = null, onClick: () -> Unit) {
    var focused by remember { mutableStateOf(false) }
    val actions = if (onDismiss == null) Modifier else Modifier
        .onPreviewKeyEvent { event ->
            if (event.key != Key.Menu) false else {
                if (event.type == KeyEventType.KeyUp) onDismiss()
                true
            }
        }
        .semantics { customActions = listOf(CustomAccessibilityAction("Remove from Continue") { onDismiss(); true }) }
    Column(Modifier.width(150.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Card(onClick = { FocusMemory.remember(stateKey, memoryKey); onClick() }, glow = CardDefaults.glow(focusedGlow = Glow(Color(0x99D32F42), 14.dp)), scale = CardDefaults.scale(focusedScale = 1.08f), modifier = FocusMemory.modifier(stateKey, memoryKey).then(actions).onFocusChanged { focused = it.hasFocus }.height(225.dp).fillMaxWidth()) {
            if (poster == null) {
                Box(Modifier.fillMaxSize().background(Color(0xFF262626)), contentAlignment = Alignment.Center) {
                    Text(label, modifier = Modifier.padding(12.dp), maxLines = 4)
                }
            } else {
                AsyncImage(poster, label, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
            }
        }
        Text(label, fontSize = 13.sp, maxLines = 2, color = if (focused) Color.White else Color(0xFFDDDDDD))
        if (focused && facts.isNotEmpty()) Text(facts, fontSize = 11.sp, color = Color(0xFFAAAAAA), maxLines = 1)
        if (focused && onDismiss != null) Text("Menu to remove", fontSize = 11.sp, color = Color(0xFFAAAAAA))
    }
}
