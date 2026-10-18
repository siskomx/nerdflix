package com.nerdflix.tv

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Button
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text

/** Playlists (per profile) and Collections (shared, hand-picked): a list of names, then the items of the one picked. Editing stays on the web app. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun ListsTab(kind: String, onOpen: (Int) -> Unit) {
    Load(kind, { Api.lists(kind) }) { lists ->
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (lists.isEmpty()) item { Text("No $kind yet. Make them in the web app.", color = Color(0xFFAAAAAA)) }
            items(lists, key = { it.id }) { l -> Button(onClick = { onOpen(l.id) }, modifier = Modifier.fillMaxWidth()) { Text("${l.name}  ·  ${l.count}", fontSize = 18.sp, modifier = Modifier.fillMaxWidth()) } }
        }
    }
}

/** Audio items play on OK, video items open their page. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun ListScreen(kind: String, id: Int, onPlay: (Item, List<Item>) -> Unit, onMovie: (Item) -> Unit) {
    Load(kind + id, { Api.listItems(kind, id) }) { l ->
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 32.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            item { Text(l.name, fontSize = 30.sp, modifier = Modifier.padding(bottom = 12.dp)) }
            if (l.items.isEmpty()) item { Text("Nothing in here yet.", color = Color(0xFFAAAAAA)) }
            items(l.items, key = { it.id }) { i ->
                Button(onClick = { if (i.type == "track") onPlay(i, l.items.dropWhile { it.id != i.id }) else onMovie(i) }, modifier = Modifier.fillMaxWidth()) { Text(i.label, fontSize = 16.sp, modifier = Modifier.fillMaxWidth()) }
            }
        }
    }
}
