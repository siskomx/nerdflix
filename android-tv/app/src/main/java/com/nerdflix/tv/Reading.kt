package com.nerdflix.tv

import android.graphics.Bitmap
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import coil.compose.AsyncImage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.io.File
import java.net.URL

private val DIM = Color(0xFFAAAAAA)

/** Books, comics and photo albums in one tab; OK on a card opens it. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun ReadingTab(onBook: (Int) -> Unit, onComic: (Int) -> Unit, onAlbum: (String) -> Unit) {
    var part by remember { mutableStateOf("Books") }
    val pills: @Composable RowScope.() -> Unit = { for (p in listOf("Books", "Comics", "Photos")) Pill(p, p == part) { part = p } }
    Column(Modifier.fillMaxSize()) {
        when (part) {
            "Comics" -> Load("comics", { Api.comics() }) { l -> Shelf(l.map { c -> CoverItem("c${c.id}", c.title, "${c.pages} pages", c.cover?.let { Api.absolute(it) }, onPlay = { onComic(c.id) }) }, "comics", "No comics yet.", pills) }
            "Photos" -> Load("albums", { Api.photoAlbums() }) { l -> Shelf(l.map { a -> CoverItem("a" + a.album, a.album, "${a.count} photos", Api.absolute(a.cover), square = true, onPlay = { onAlbum(a.album) }) }, "photos", "No photos yet.", pills) }
            else -> Load("books", { Api.books() }) { l -> Shelf(l.map { b -> CoverItem("b${b.id}", b.title, b.author ?: b.format, b.cover?.let { Api.absolute(it) }, onPlay = { onBook(b.id) }) }, "books", "No books yet.", pills) }
        }
    }
}

@Composable
private fun Shelf(items: List<CoverItem>, key: String, empty: String, pills: @Composable RowScope.() -> Unit) {
    if (items.isEmpty()) { Row(Modifier.padding(horizontal = 48.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), content = pills); Text(empty, Modifier.padding(48.dp), color = DIM) }
    else Coverflow(items, key, pills = pills)
}

/** Page-turner shared by comics and photos: Left/Right (or OK for next) move, Back leaves. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
private fun Pager(count: Int, start: Int, onPage: (Int) -> Unit, label: (Int) -> String, content: @Composable (Int) -> Unit) {
    var i by remember { mutableIntStateOf(start.coerceIn(0, (count - 1).coerceAtLeast(0))) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    LaunchedEffect(i) { delay(800); onPage(i) } // saved once the reader stops turning pages
    Box(Modifier.fillMaxSize().background(Color.Black).focusRequester(focus).focusable().onPreviewKeyEvent { e ->
        if (e.type != KeyEventType.KeyUp) return@onPreviewKeyEvent false
        when (e.key) {
            Key.DirectionRight, Key.DirectionCenter, Key.Enter, Key.PageDown -> { i = (i + 1).coerceAtMost(count - 1); true }
            Key.DirectionLeft, Key.PageUp -> { i = (i - 1).coerceAtLeast(0); true }
            else -> false
        }
    }) {
        content(i)
        Text(label(i), Modifier.align(Alignment.BottomCenter).padding(12.dp).background(Color(0x99000000)).padding(horizontal = 10.dp, vertical = 2.dp), fontSize = 13.sp, color = DIM)
    }
}

@Composable
fun ComicScreen(id: Int) = Load("comic$id", { Api.comic(id) }) { c ->
    Pager(c.pages, c.page, { p -> Thread { runCatching { kotlinx.coroutines.runBlocking { Api.saveComicPage(id, p) } } }.start() }, { "${c.title} · ${it + 1}/${c.pages}" }) { p ->
        AsyncImage(c.base.let { Api.absolute(it) } + p, null, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
    }
}

@Composable
fun PhotoScreen(album: String) = Load("photos$album", { Api.photos(album) }) { l ->
    if (l.isEmpty()) Text("Empty album.", Modifier.padding(48.dp), color = DIM)
    else Pager(l.size, 0, {}, { "$album · ${it + 1}/${l.size}" }) { p -> AsyncImage(Api.absolute(l[p].full), null, Modifier.fillMaxSize(), contentScale = ContentScale.Fit) }
}

/** EPUB: the server's chapter files in a WebView (Left/Right = previous/next chapter, Up/Down scroll). PDF: rendered page by page on the TV. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun BookScreen(id: Int) = Load("book$id", { Api.book(id) }) { b ->
    if (b.format == "pdf") PdfBook(b) else {
        var ch by remember { mutableIntStateOf(0) }
        val focus = remember { FocusRequester() }
        var web by remember { mutableStateOf<WebView?>(null) }
        LaunchedEffect(Unit) { focus.requestFocus() }
        if (b.spine.isEmpty()) { Text("This book has no readable chapters.", Modifier.padding(48.dp), color = DIM); return@Load }
        Box(Modifier.fillMaxSize().background(Color.White).focusRequester(focus).focusable().onPreviewKeyEvent { e ->
            if (e.type != KeyEventType.KeyUp) return@onPreviewKeyEvent false
            when (e.key) {
                Key.DirectionRight, Key.PageDown -> { ch = (ch + 1).coerceAtMost(b.spine.size - 1); true }
                Key.DirectionLeft, Key.PageUp -> { ch = (ch - 1).coerceAtLeast(0); true }
                Key.DirectionDown -> { web?.pageDown(false); true }
                Key.DirectionUp -> { web?.pageUp(false); true }
                else -> false
            }
        }) {
            AndroidView(factory = { c -> WebView(c).also { w -> w.webViewClient = WebViewClient(); w.isFocusable = false; web = w } },
                modifier = Modifier.fillMaxSize(), update = { w -> w.loadUrl(Api.absolute(b.base) + b.spine[ch].split("/").joinToString("/") { java.net.URLEncoder.encode(it, "UTF-8").replace("+", "%20") }) })
            Text("${b.title} · chapter ${ch + 1}/${b.spine.size}  (◀ ▶ chapters, ▲ ▼ scroll)", Modifier.align(Alignment.BottomCenter).background(Color(0xCC000000)).padding(horizontal = 10.dp, vertical = 2.dp), fontSize = 13.sp, color = Color.White)
        }
    }
}

@Composable
private fun PdfBook(b: BookDetail) {
    val ctx = LocalContext.current
    var renderer by remember { mutableStateOf<PdfRenderer?>(null) }
    var err by remember { mutableStateOf("") }
    LaunchedEffect(b.id) {
        withContext(Dispatchers.IO) {
            runCatching {
                val f = File(ctx.cacheDir, "book${b.id}.pdf")
                if (!f.exists()) URL(Api.absolute(b.file ?: "")).openStream().use { i -> f.outputStream().use { i.copyTo(it) } }
                renderer = PdfRenderer(ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY))
            }.onFailure { err = "Can't open this PDF (${it.message})" }
        }
    }
    DisposableEffect(Unit) { onDispose { runCatching { renderer?.close() } } }
    val r = renderer
    if (r == null) { Text(err.ifEmpty { "Loading…" }, Modifier.padding(48.dp), color = DIM); return }
    Pager(r.pageCount, 0, {}, { "${b.title} · ${it + 1}/${r.pageCount}" }) { p ->
        var bmp by remember(p) { mutableStateOf<Bitmap?>(null) }
        LaunchedEffect(p) {
            bmp = withContext(Dispatchers.IO) {
                val pg = r.openPage(p)
                try {
                    val w = 1600; val h = w * pg.height / pg.width
                    Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).also { it.eraseColor(android.graphics.Color.WHITE); pg.render(it, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY) }
                } finally { pg.close() }
            }
        }
        bmp?.let { Image(it.asImageBitmap(), null, Modifier.fillMaxSize(), contentScale = ContentScale.Fit) }
    }
}
