package com.nerdflix.tv

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import kotlinx.coroutines.flow.first

@Composable
private fun rememberListFocus(state: LazyListState, index: Int?, onRestored: () -> Unit = {}): FocusRequester {
    val requester = remember { FocusRequester() }
    val restored by rememberUpdatedState(onRestored)
    LaunchedEffect(state, index) {
        if (index != null) {
            snapshotFlow { state.layoutInfo.totalItemsCount }.first { it > index }
            if (state.layoutInfo.visibleItemsInfo.none { it.index == index }) state.scrollToItem(index)
            snapshotFlow { state.layoutInfo.visibleItemsInfo.any { it.index == index } }.first { it }
            withFrameNanos { }
            if (requester.requestFocus()) restored()
        }
    }
    return requester
}

/** Playlists (per profile) and Collections (shared, hand-picked): a list of names, then the items of the one picked. Editing stays on the web app. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun ListsTab(kind: String, restoreId: Int?, onFocusRestored: () -> Unit, onOpen: (Int) -> Unit) {
    Load(kind, { Api.lists(kind) }) { lists ->
        val state = rememberLazyListState()
        val index = restoreId?.let { id -> lists.indexOfFirst { it.id == id }.coerceAtLeast(0) }
            ?.takeIf { lists.isNotEmpty() }
        val focus = rememberListFocus(state, index, onFocusRestored)
        LazyColumn(Modifier.fillMaxSize(), state = state, contentPadding = PaddingValues(horizontal = 48.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (lists.isEmpty()) item { Text("No $kind yet. Make them in the web app.", color = Color(0xFFAAAAAA)) }
            itemsIndexed(lists, key = { _, list -> list.id }) { position, l ->
                val modifier = if (position == index) Modifier.focusRequester(focus) else Modifier
                Button(onClick = { onOpen(l.id) }, modifier = modifier.fillMaxWidth()) {
                    Text("${l.name}  ·  ${l.count}", fontSize = 18.sp, modifier = Modifier.fillMaxWidth())
                }
            }
        }
    }
}

/** Audio items play on OK, video items open their page. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun ListScreen(kind: String, id: Int, restoreId: Int?, onPlay: (Item, List<Item>) -> Unit, onMovie: (Item) -> Unit) {
    Load(kind + id, { Api.listItems(kind, id) }) { l ->
        val state = rememberLazyListState()
        val index = l.items.indexOfFirst { it.id == restoreId }.coerceAtLeast(0).takeIf { l.items.isNotEmpty() }
        val focus = rememberListFocus(state, index?.plus(1))
        LazyColumn(Modifier.fillMaxSize(), state = state, contentPadding = PaddingValues(horizontal = 48.dp, vertical = 32.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            item { Text(l.name, fontSize = 30.sp, modifier = Modifier.padding(bottom = 12.dp)) }
            if (l.items.isEmpty()) item { Text("Nothing in here yet.", color = Color(0xFFAAAAAA)) }
            itemsIndexed(l.items, key = { _, item -> item.id }) { position, i ->
                val modifier = if (position == index) Modifier.focusRequester(focus) else Modifier
                Button(onClick = { if (i.type == "track") onPlay(i, l.items.drop(position)) else onMovie(i) }, modifier = modifier.fillMaxWidth()) {
                    Text(i.label, fontSize = 16.sp, modifier = Modifier.fillMaxWidth())
                }
            }
        }
    }
}
