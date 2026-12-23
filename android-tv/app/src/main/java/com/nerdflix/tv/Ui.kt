package com.nerdflix.tv

import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.focusRestorer
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.zIndex
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.*
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Border
import androidx.tv.material3.ButtonColors
import androidx.tv.material3.ButtonDefaults
import androidx.tv.material3.CardDefaults
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import coil.compose.AsyncImage
import coil.imageLoader
import coil.request.ImageRequest
import kotlin.math.abs
import kotlin.math.sign

// Text and focus on the application canvas. Video overlays use a dark scheme.
// Button and Card below shadow androidx.tv.material3's (same package, no import) so every existing call site gets the ring.

internal val TvInk: Color
    @Composable get() = androidx.tv.material3.MaterialTheme.colorScheme.onBackground
internal val TvMuted: Color
    @Composable get() = androidx.tv.material3.MaterialTheme.colorScheme.onSurfaceVariant
internal val TvRing: Color
    @Composable get() = TvInk

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun Button(onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, shape: Shape = RoundedCornerShape(TvDesign.radius), colors: ButtonColors = ButtonDefaults.colors(),
           contentPadding: PaddingValues = ButtonDefaults.ContentPadding, content: @Composable RowScope.() -> Unit) =
    androidx.tv.material3.Button(onClick, modifier, enabled = enabled, shape = ButtonDefaults.shape(shape), colors = colors, border = ButtonDefaults.border(focusedBorder = Border(BorderStroke(TvDesign.ringWidth, TvRing), shape = shape)),
        contentPadding = contentPadding, content = content)

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun Card(onClick: () -> Unit, modifier: Modifier = Modifier, glow: androidx.tv.material3.CardGlow = CardDefaults.glow(), scale: androidx.tv.material3.CardScale = CardDefaults.scale(),
         onLongClick: (() -> Unit)? = null, content: @Composable ColumnScope.() -> Unit) =
    androidx.tv.material3.Card(onClick, modifier, onLongClick = onLongClick, shape = CardDefaults.shape(RoundedCornerShape(10.dp)), scale = scale, glow = glow, border = CardDefaults.border(focusedBorder = Border(BorderStroke(3.dp, TvRing), shape = RoundedCornerShape(10.dp))), content = content)

/** Rounded pill button (Songs, Albums, Playlists ...); the chosen one is filled white. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun Pill(label: String, selected: Boolean = false, modifier: Modifier = Modifier, onClick: () -> Unit) =
    Button(onClick, modifier.semantics { if (selected) this.selected = true }, shape = RoundedCornerShape(50), contentPadding = PaddingValues(horizontal = 18.dp, vertical = 8.dp),
        colors = ButtonDefaults.colors(containerColor = if (selected) Color.White else Color(0xFF2A2A2A), contentColor = if (selected) Color.Black else Color.White,
            focusedContainerColor = Color.White, focusedContentColor = Color.Black)) { Text(label, fontSize = 14.sp, maxLines = 1) }

/** One cover in a [Coverflow]. [onOpen] is OK on the cover, [onPlay] the round button. */
class CoverItem(val key: String, val title: String, val sub: String?, val image: String?, val square: Boolean = false, val onPlay: () -> Unit, val onOpen: () -> Unit = onPlay)

private val picks = mutableMapOf<String, Int>() // selected cover per flow, so Back lands on the same one

/** The cover's average colour (tiny decode through Coil's cache), for the ambient glow behind the flow. */
private suspend fun tintOf(ctx: android.content.Context, url: String?): Color? {
    if (url == null) return null
    val d = ctx.imageLoader.execute(ImageRequest.Builder(ctx).data(url).allowHardware(false).size(32).build()).drawable ?: return null
    val b = (d as? android.graphics.drawable.BitmapDrawable)?.bitmap ?: return null
    return Color(android.graphics.Bitmap.createScaledBitmap(b, 1, 1, true).getPixel(0, 0))
}

/**
 * Coverflow: Left/Right slide through covers, the centred one is large with a reflection and a white ring while focused, OK opens it.
 * Below it: title, subtitle, a round Play button and [pills]. The background glows with the centred cover's colour. Mirrors web/ui.js.
 */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun Coverflow(items: List<CoverItem>, stateKey: String, modifier: Modifier = Modifier, playLabel: String = "▶", coverHeight: androidx.compose.ui.unit.Dp = 250.dp, pills: @Composable RowScope.() -> Unit = {}) {
    if (items.isEmpty()) return
    val ctx = LocalContext.current
    var sel by remember(stateKey) { mutableIntStateOf((picks[stateKey] ?: 0).coerceIn(0, items.lastIndex)) }
    sel = sel.coerceIn(0, items.lastIndex)
    var focused by remember { mutableStateOf(false) }
    var tint by remember { mutableStateOf(Color(0xFF101010)) }
    val cur = items[sel]
    LaunchedEffect(cur.key) { picks[stateKey] = sel; tintOf(ctx, cur.image)?.let { tint = it } }
    val glow by animateColorAsState(tint.copy(alpha = 0.55f), tween(500), label = "ambient")
    val h = coverHeight
    Column(modifier.fillMaxWidth().background(Brush.verticalGradient(listOf(glow, Color.Transparent))).padding(top = 8.dp, bottom = 12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Box(Modifier.fillMaxWidth().height(h + 64.dp).onFocusChanged { focused = it.isFocused }.focusable().onPreviewKeyEvent { e ->
            if (e.type == KeyEventType.KeyDown && e.key == Key.DirectionLeft) { if (sel > 0) sel--; true }
            else if (e.type == KeyEventType.KeyDown && e.key == Key.DirectionRight) { if (sel < items.lastIndex) sel++; true }
            else if (e.type == KeyEventType.KeyUp && (e.key == Key.DirectionCenter || e.key == Key.Enter)) { cur.onOpen(); true }
            else false
        }, contentAlignment = Alignment.TopCenter) {
            for (off in -3..3) {
                val i = sel + off
                if (i !in items.indices) continue
                key(items[i].key) { CoverSlot(items[i], off, h, focused && off == 0) }
            }
        }
        Text(cur.title, fontSize = 26.sp, maxLines = 1, modifier = Modifier.padding(horizontal = 48.dp))
        if (cur.sub != null) Text(cur.sub, fontSize = 14.sp, color = TvMuted, maxLines = 1)
        Row(Modifier.padding(top = 10.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            Button(cur.onPlay, Modifier.size(52.dp), shape = CircleShape, contentPadding = PaddingValues(0.dp),
                colors = ButtonDefaults.colors(containerColor = Color.White, contentColor = Color.Black, focusedContainerColor = Color(0xFFD32F42), focusedContentColor = Color.White)) { Text(playLabel, fontSize = 20.sp) }
            pills()
        }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun CoverSlot(c: CoverItem, off: Int, h: Dp, ring: Boolean) {
    val w = if (c.square) h else h * 2 / 3
    val a = abs(off)
    val x by animateFloatAsState(if (off == 0) 0f else off.sign * (w.value * 0.5f + 70f + (a - 1) * 70f), tween(300), label = "x")
    val s by animateFloatAsState(if (off == 0) 1f else 0.78f - (a - 1) * 0.1f, tween(300), label = "s")
    Column(Modifier.size(w, h + 64.dp).graphicsLayer {
        translationX = x.dp.toPx(); scaleX = s; scaleY = s; alpha = if (a == 3) 0.5f else 1f
        shadowElevation = 0f; transformOrigin = androidx.compose.ui.graphics.TransformOrigin(0.5f, 0f)
    }.zIndex(3f - a)) {
        val shape = RoundedCornerShape(10.dp)
        AsyncImage(c.image, c.title, Modifier.size(w, h).clip(shape).background(Color(0xFF222222)).then(if (ring) Modifier.border(4.dp, TvRing, shape) else Modifier), contentScale = ContentScale.Crop)
        // reflection: the cover upside down, fading out
        Box(Modifier.size(w, 64.dp).clipToBounds()) {
            AsyncImage(c.image, null, Modifier.size(w, h).graphicsLayer { scaleY = -1f; compositingStrategy = CompositingStrategy.Offscreen }.drawWithContent {
                drawContent(); drawRect(Brush.verticalGradient(listOf(Color.White.copy(alpha = 0.35f), Color.Transparent), endY = 64.dp.toPx()), blendMode = BlendMode.DstIn)
            }, contentScale = ContentScale.Crop)
        }
    }
}

/** A list in a popup, opened on the current choice; used where cycling one value per press would be too slow. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun PickerDialog(title: String, options: List<Pair<String, String>>, selected: String, onDismiss: () -> Unit, onPick: (String) -> Unit) {
    val start = remember { androidx.compose.ui.focus.FocusRequester() }
    val idx = options.indexOfFirst { it.first == selected }.coerceAtLeast(0)
    androidx.compose.ui.window.Popup(alignment = Alignment.Center, onDismissRequest = onDismiss, properties = androidx.compose.ui.window.PopupProperties(focusable = true)) {
        LaunchedEffect(Unit) { kotlinx.coroutines.delay(60); runCatching { start.requestFocus() } }
        Column(Modifier.width(440.dp).heightIn(max = 400.dp).background(Color(0xFF1E1E1E), RoundedCornerShape(12.dp)).padding(12.dp)) {
            Text(title, Modifier.padding(8.dp), color = Color.White, fontSize = 18.sp)
            androidx.compose.foundation.lazy.LazyColumn(state = androidx.compose.foundation.lazy.rememberLazyListState(idx), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                items(options.size) { i ->
                    val o = options[i]
                    Button(onClick = { onPick(o.first) }, modifier = Modifier.fillMaxWidth().then(if (i == idx) Modifier.focusRequester(start) else Modifier)) {
                        Text((if (o.first == selected) "✓  " else "") + o.second, fontSize = 16.sp, maxLines = 1)
                    }
                }
            }
        }
    }
}

/** A saved library named by its address reads as the bare host, not a truncated URL. */
internal fun String.friendlyServer() =
    if (startsWith("http://") || startsWith("https://")) substringAfter("://").substringBefore("/").substringBefore(":") else this

/** Moving into a chip row lands on [first] the first time, then on the chip last focused there. */
@OptIn(androidx.compose.ui.ExperimentalComposeUiApi::class)
internal fun Modifier.enterAtFirst(first: androidx.compose.ui.focus.FocusRequester) = this.focusRestorer(first)
