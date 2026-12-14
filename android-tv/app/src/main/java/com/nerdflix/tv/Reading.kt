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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

private val DIM = Color(0xFFAAAAAA)

/** Books, comics and photo albums in one tab; OK on a card opens it. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun ReadingTab(
    section: String,
    onSection: (String) -> Unit,
    restoreFocus: Boolean,
    onFocusRestored: () -> Unit,
    onBook: (Int) -> Unit,
    onComic: (Int) -> Unit,
    onAlbum: (String) -> Unit,
) {
    val selected = remember { FocusRequester() }
    LaunchedEffect(restoreFocus) {
        if (restoreFocus) {
            withFrameNanos { }
            selected.requestFocus()
            onFocusRestored()
        }
    }
    Column(Modifier.fillMaxSize()) {
        // Keep the section buttons focused while replacing or loading the shelf below them.
        Row(Modifier.padding(horizontal = 48.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (part in listOf("Books", "Comics", "Photos")) {
                val focus = if (part == section) Modifier.focusRequester(selected) else Modifier
                Pill(part, part == section, focus) { onSection(part) }
            }
        }
        when (section) {
            "Comics" -> Load("comics", { Api.comics() }) { l -> Shelf(l.map { c -> CoverItem("c${c.id}", c.title, "${c.pages} pages", c.cover?.let { Api.absolute(it) }, onPlay = { onComic(c.id) }) }, "comics", "No comics yet.") }
            "Photos" -> Load("albums", { Api.photoAlbums() }) { l -> Shelf(l.map { a -> CoverItem("a" + a.album, a.album, "${a.count} photos", Api.absolute(a.cover), square = true, onPlay = { onAlbum(a.album) }) }, "photos", "No photos yet.") }
            else -> Load("books", { Api.books() }) { l -> Shelf(l.map { b -> CoverItem("b${b.id}", b.title, b.author ?: b.format, b.cover?.let { Api.absolute(it) }, onPlay = { onBook(b.id) }) }, "books", "No books yet.") }
        }
    }
}

@Composable
private fun Shelf(items: List<CoverItem>, key: String, empty: String) {
    if (items.isEmpty()) Text(empty, Modifier.padding(48.dp), color = TvMuted)
    else Coverflow(items, key)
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
internal fun ComicScreen(id: Int, owner: Api.PlaybackOwner) = Load(owner, { Api.comic(id, owner) }) { c ->
    var latest by remember(owner) { mutableStateOf(c) }
    Pager(c.pages, c.page, { p -> Thread { runCatching { kotlinx.coroutines.runBlocking { Api.saveComicPage(owner, id, p) } } }.start() }, { "${c.title} · ${it + 1}/${c.pages}" }) { p ->
        SignedReaderImage(p, latest.base.takeIf { p < latest.pages }?.plus(p), owner) { latest = Api.comic(id, owner) }
    }
}

@Composable
internal fun PhotoScreen(album: String, owner: Api.PlaybackOwner) = Load(owner, { Api.photos(album, owner) }) { l ->
    var links by remember(owner) { mutableStateOf(l.associateBy { it.id }) }
    if (l.isEmpty()) Text("Empty album.", Modifier.padding(48.dp), color = TvMuted)
    else Pager(l.size, 0, {}, { "$album · ${it + 1}/${l.size}" }) { p ->
        val id = l[p].id
        SignedReaderImage(id, links[id]?.full, owner) { links = Api.photos(album, owner).associateBy { it.id } }
    }
}

@Composable
private fun SignedReaderImage(page: Int, path: String?, owner: Api.PlaybackOwner, refresh: suspend () -> Unit) {
    var retried by remember(page) { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    AsyncImage(
        model = path?.let(owner::absolute),
        contentDescription = null,
        modifier = Modifier.fillMaxSize(),
        contentScale = ContentScale.Fit,
        onError = {
            if (!retried) {
                retried = true
                if (!refreshing && path != null) {
                    refreshing = true
                    scope.launch {
                        try { refresh() }
                        catch (e: CancellationException) { throw e }
                        catch (_: Exception) { /* The reader can still turn to another page. */ }
                        finally { refreshing = false }
                    }
                }
            }
        },
    )
}

internal data class BookPosition(val index: Int, val fraction: Double = 0.0) {
    val location get() = "$index:$fraction"
    fun progress(count: Int) = (index + fraction) / count.coerceAtLeast(1)

    companion object {
        fun from(location: String?, count: Int): BookPosition {
            val pieces = location.orEmpty().split(':', limit = 2)
            val index = pieces.first().toIntOrNull()?.takeIf { it in 0 until count } ?: return BookPosition(0)
            val fraction = pieces.getOrNull(1)?.toDoubleOrNull()?.takeIf { it in 0.0..1.0 } ?: 0.0
            return BookPosition(index, fraction)
        }
    }
}

private class ChapterView(context: android.content.Context) : WebView(context) {
    private var requested: String? = null
    private var ready = false
    private var initialFraction = 0.0
    var onPosition: (Double) -> Unit = {}

    init {
        isFocusable = false
        webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                if (url != requested) return
                postVisualStateCallback(0, object : VisualStateCallback() {
                    override fun onComplete(requestId: Long) {
                        if (url != requested) return
                        scrollTo(0, (maximumScroll() * initialFraction).toInt())
                        ready = true
                    }
                })
            }
        }
        setOnScrollChangeListener { _, _, y, _, _ ->
            val extent = maximumScroll()
            if (ready && extent > 0) onPosition((y.toDouble() / extent).coerceIn(0.0, 1.0))
        }
    }

    private fun maximumScroll() = (computeVerticalScrollRange() - computeVerticalScrollExtent()).coerceAtLeast(0)

    fun show(url: String, fraction: Double) {
        if (requested == url) return
        requested = url
        ready = false
        initialFraction = fraction
        loadUrl(url)
    }
}

@Composable
private fun SaveBookPosition(owner: Api.PlaybackOwner, id: Int, count: Int, position: BookPosition?) {
    val latest by rememberUpdatedState(position)
    LaunchedEffect(owner, id, count) {
        snapshotFlow { latest }
            .filterNotNull()
            .conflate()
            .collect { point ->
                try { Api.saveBookProgress(owner, id, point.location, point.progress(count)) }
                catch (e: kotlinx.coroutines.CancellationException) { throw e }
                catch (_: Exception) { /* The next reader movement can save the new position. */ }
            }
    }
}

/** EPUB: the server's chapter files in a WebView (Left/Right = previous/next chapter, Up/Down scroll). PDF: rendered page by page on the TV. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun BookScreen(id: Int, owner: Api.PlaybackOwner) = Load(owner, { Api.book(id, owner) }) { b ->
    if (b.format == "pdf") PdfBook(b, owner) else {
        val initial = remember(b.id) { BookPosition.from(b.loc, b.spine.size) }
        var position by remember(b.id) { mutableStateOf(initial) }
        var changed by remember(b.id) { mutableStateOf(false) }
        var ch by remember(b.id) { mutableIntStateOf(initial.index) }
        val focus = remember { FocusRequester() }
        var web by remember { mutableStateOf<ChapterView?>(null) }
        LaunchedEffect(Unit) { focus.requestFocus() }
        if (b.spine.isEmpty()) { Text("This book has no readable chapters.", Modifier.padding(48.dp), color = TvMuted); return@Load }
        SaveBookPosition(owner, b.id, b.spine.size, position.takeIf { changed })
        fun turn(to: Int) {
            if (ch == to) return
            ch = to
            position = BookPosition(to)
            changed = true
        }
        Box(Modifier.fillMaxSize().background(Color.White).focusRequester(focus).focusable().onPreviewKeyEvent { e ->
            if (e.type != KeyEventType.KeyUp) return@onPreviewKeyEvent false
            when (e.key) {
                Key.DirectionRight, Key.PageDown -> { turn((ch + 1).coerceAtMost(b.spine.size - 1)); true }
                Key.DirectionLeft, Key.PageUp -> { turn((ch - 1).coerceAtLeast(0)); true }
                Key.DirectionDown -> { web?.pageDown(false); true }
                Key.DirectionUp -> { web?.pageUp(false); true }
                else -> false
            }
        }) {
            AndroidView(
                factory = { context -> ChapterView(context).also { web = it } },
                modifier = Modifier.fillMaxSize(),
                update = { view ->
                    val chapter = ch
                    view.onPosition = { fraction ->
                        if (ch == chapter) {
                            position = BookPosition(chapter, fraction)
                            changed = true
                        }
                    }
                    val path = b.spine[chapter].split("/").joinToString("/") { java.net.URLEncoder.encode(it, "UTF-8").replace("+", "%20") }
                    view.show(owner.absolute(b.base) + path, position.fraction)
                },
                onRelease = { it.destroy() },
            )
            Text("${b.title} · chapter ${ch + 1}/${b.spine.size}  (◀ ▶ chapters, ▲ ▼ scroll)", Modifier.align(Alignment.BottomCenter).background(Color(0xCC000000)).padding(horizontal = 10.dp, vertical = 2.dp), fontSize = 13.sp, color = Color.White)
        }
    }
}

@Composable
private fun PdfBook(b: BookDetail, owner: Api.PlaybackOwner) {
    val ctx = LocalContext.current
    var renderer by remember(owner, b.file) { mutableStateOf<PdfRenderer?>(null) }
    var err by remember(owner, b.file) { mutableStateOf("") }
    LaunchedEffect(owner, b.file) {
        try {
            withContext(Dispatchers.IO) {
                val file = File.createTempFile("reader-", ".pdf", ctx.cacheDir)
                try {
                    Api.downloadPdf(b, file, owner)
                    val fd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
                    val loaded = try { PdfRenderer(fd) } catch (e: Exception) { fd.close(); throw e }
                    var installed = false
                    try {
                        withContext(Dispatchers.Main) {
                            renderer = loaded
                            installed = true
                        }
                    } finally {
                        if (!installed) loaded.close()
                    }
                } finally { file.delete() }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            err = "Can't open this PDF (${e.message})"
        }
    }
    DisposableEffect(owner, b.file) { onDispose { runCatching { renderer?.close() } } }
    val r = renderer
    if (r == null) { Text(err.ifEmpty { "Loading…" }, Modifier.padding(48.dp), color = TvMuted); return }
    val initial = remember(b.id, r.pageCount) { BookPosition.from(b.loc, r.pageCount) }
    var position by remember(b.id) { mutableStateOf<BookPosition?>(null) }
    SaveBookPosition(owner, b.id, r.pageCount, position)
    Pager(r.pageCount, initial.index, { page -> if (page != initial.index || position != null) position = BookPosition(page) }, { "${b.title} · ${it + 1}/${r.pageCount}" }) { p ->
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
