package com.nerdflix.tv

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.ButtonDefaults
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Text
import coil.compose.AsyncImage

internal const val GUIDE_HALF_HOUR = 1_800_000L
private val channelWidth = 149.dp
private val channelGap = 4.dp
private val guideShape = RoundedCornerShape(6.dp)

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun GuidePreview(
    owner: Api.PlaybackOwner, row: Row, programme: Prog?, now: Long, today: Boolean,
    offline: Boolean, note: String, favourite: Boolean,
    onWatch: () -> Unit, onFav: () -> Unit, onMore: () -> Unit, preview: @Composable () -> Unit,
) {
    val background = MaterialTheme.colorScheme.background
    Box(Modifier.fillMaxWidth().height(212.dp)) {
        if (programme?.art == null) {
            val accent = MaterialTheme.colorScheme.primary
            Box(Modifier.matchParentSize().background(Brush.horizontalGradient(
                0f to background, .72f to MaterialTheme.colorScheme.surfaceVariant, 1f to background,
            )))
            Column(Modifier.align(Alignment.CenterEnd).padding(end = TvDesign.gutter)
                .size(192.dp, 108.dp).clip(guideShape).background(accent.copy(alpha = .09f)),
                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
                Text(row.label, color = TvMuted, fontSize = TvDesign.caption)
                Text(row.name, Modifier.padding(horizontal = 12.dp), fontWeight = FontWeight.Bold,
                    fontSize = 20.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        programme?.art?.let {
            AsyncImage(owner.image(it, "w780"), null, Modifier.align(Alignment.CenterEnd).fillMaxWidth(.68f).fillMaxHeight(),
                contentScale = ContentScale.Crop)
            Box(Modifier.matchParentSize().background(Brush.horizontalGradient(
                0f to background, .35f to background, 1f to background.copy(alpha = .14f),
            )))
            Box(Modifier.matchParentSize().background(Brush.verticalGradient(
                .42f to Color.Transparent, 1f to background,
            )))
        }
        Column(Modifier.align(Alignment.CenterStart).padding(start = 48.dp).fillMaxWidth(.61f),
            verticalArrangement = Arrangement.spacedBy(6.dp)) {
            val live = today && programme != null && programme.start <= now && now < programme.end
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (live) Text("● LIVE", Modifier.background(MaterialTheme.colorScheme.primary, guideShape)
                    .padding(horizontal = 6.dp, vertical = 2.dp), color = MaterialTheme.colorScheme.onPrimary,
                    fontSize = 11.sp, fontWeight = FontWeight.Bold)
                Text(row.name + (programme?.let { " · ${clock(it.start)}–${clock(it.end)}" } ?: ""),
                    fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text(programme?.title ?: row.name, fontSize = 36.sp, lineHeight = 38.sp,
                fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(note.ifBlank { if (offline) "Server offline · public streams only" else programme?.text.orEmpty() },
                fontSize = 14.sp, lineHeight = 17.sp, maxLines = 2, overflow = TextOverflow.Ellipsis, color = TvMuted)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Pill("▶  Watch live", onClick = onWatch)
                Pill(if (favourite) "★ Favourite" else "☆ Favourite", onClick = onFav)
                if (programme != null) Pill("More", onClick = onMore)
            }
        }
        Box(Modifier.align(Alignment.CenterEnd).padding(end = 48.dp)) { preview() }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun GuideTimes(start: Long, now: Long) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 48.dp).height(30.dp), horizontalArrangement = Arrangement.spacedBy(channelGap),
        verticalAlignment = Alignment.Bottom) {
        Text("Channels", Modifier.width(channelWidth).padding(bottom = 6.dp), color = TvMuted, fontSize = 12.sp)
        BoxWithConstraints(Modifier.weight(1f).fillMaxHeight()) {
            val lane = maxWidth
            repeat(3) { index ->
                Text(clock(start + index * GUIDE_HALF_HOUR), Modifier.offset(x = lane * (index / 3f)).padding(top = 6.dp),
                    color = TvMuted, fontSize = 12.sp)
            }
            Box(Modifier.align(Alignment.BottomStart)
                .offset(x = lane * ((now - start).toFloat() / (3 * GUIDE_HALF_HOUR)))
                .size(6.dp).background(MaterialTheme.colorScheme.primary, RoundedCornerShape(50)))
        }
    }
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun GuideChannelRow(
    owner: Api.PlaybackOwner, row: Row, programmes: List<Prog>, start: Long, end: Long, now: Long,
    favourite: Boolean, restoreIndex: Int?, restoreFocus: FocusRequester,
    onFocus: (Prog?, Int) -> Unit, onOpen: (Prog?, Int) -> Unit,
) {
    val colours = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().height(42.dp), horizontalArrangement = Arrangement.spacedBy(channelGap)) {
        Row(Modifier.width(channelWidth).fillMaxHeight().background(colours.surface, guideShape).padding(horizontal = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(row.label, color = TvMuted, fontSize = 11.sp, maxLines = 1, modifier = Modifier.width(24.dp))
            Box(Modifier.size(23.dp).clip(guideShape).background(colours.surfaceVariant), contentAlignment = Alignment.Center) {
                Text(row.name.take(1), fontWeight = FontWeight.Bold, fontSize = 14.sp)
                row.logo?.let { AsyncImage(owner.image(it, "w92"), null, Modifier.fillMaxSize(), contentScale = ContentScale.Fit) }
            }
            Text((if (favourite) "★ " else "") + row.name, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        BoxWithConstraints(Modifier.weight(1f).fillMaxHeight()) {
            val lane = maxWidth
            val duration = (end - start).toFloat()
            val cells: List<Prog?> = if (programmes.isEmpty()) listOf(null) else programmes
            cells.forEachIndexed { index, programme ->
                val left = programme?.start?.coerceAtLeast(start) ?: start
                val right = programme?.end?.coerceAtMost(end) ?: end
                val x = lane * ((left - start) / duration)
                val width = lane * ((right - left) / duration)
                val focus = if (index == restoreIndex?.coerceAtMost(cells.lastIndex)) Modifier.focusRequester(restoreFocus) else Modifier
                Button(onClick = { onOpen(programme, index) },
                    modifier = Modifier.offset(x = x).width(width).fillMaxHeight().padding(end = channelGap)
                        .then(focus).onFocusChanged { if (it.isFocused) onFocus(programme, index) },
                    shape = guideShape,
                    contentPadding = PaddingValues(0.dp),
                    colors = ButtonDefaults.colors(containerColor = colours.surfaceVariant, contentColor = colours.onSurface,
                        focusedContainerColor = colours.secondaryContainer, focusedContentColor = colours.onSecondaryContainer),
                ) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.CenterStart) {
                        Text(programme?.title ?: "Watch live", Modifier.padding(horizontal = 10.dp),
                            fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (programme != null && programme.start <= now && now < programme.end) {
                            Box(Modifier.align(Alignment.BottomStart).height(2.dp)
                                .fillMaxWidth(((now - left).toFloat() / (right - left)).coerceIn(0f, 1f))
                                .background(colours.primary))
                        }
                    }
                }
            }
        }
    }
}
