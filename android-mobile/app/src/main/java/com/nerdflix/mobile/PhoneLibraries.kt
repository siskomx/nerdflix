package com.nerdflix.mobile

import android.app.AlertDialog
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.lifecycle.lifecycleScope
import com.nerdflix.host.CombinedResult
import com.nerdflix.host.CombinedSource
import com.nerdflix.host.RegisteredProfile
import com.nerdflix.host.SourceConnection
import com.nerdflix.host.LibraryAction
import com.nerdflix.host.LibraryBatchException
import com.nerdflix.host.LibraryCard
import com.nerdflix.host.LibraryItem
import com.nerdflix.host.LibraryProgress
import com.nerdflix.host.LibraryRef
import com.nerdflix.host.LibrarySnapshot
import com.nerdflix.host.LibraryVariant
import com.nerdflix.host.LibraryView
import com.nerdflix.host.libraryQuery
import com.nerdflix.host.writeCombinedWatchlist
import com.nerdflix.host.combinedRequest
import com.nerdflix.host.combinedSources
import java.io.IOException
import java.net.URLEncoder
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import org.json.JSONArray
import org.json.JSONObject

internal data class PhoneTitle(
    val id: Long, val kind: String, val title: String, val tmdbId: Long?,
    val season: Int?, val episode: Int?, val resolution: String?,
    val saved: Boolean, val progress: LibraryProgress?,
) {
    fun libraryCard(source: CombinedSource) = LibraryCard(source, this, LibraryItem(
        kind, id.toString(), tmdbId?.toString(), season, episode, saved, progress,
    ))
}

private data class PhoneResults(val recent: List<PhoneTitle>, val continuing: List<PhoneTitle>)
private enum class PhoneTab { Home, Search, Watchlist }

internal fun pairedAdult(viewer: JSONObject, credential: String): RegisteredProfile? {
    if (viewer.optString("kind") != "device" || viewer.opt("profileKids") != false || viewer.opt("locked") != false) return null
    val id = viewer.optLong("profile")
    return id.takeIf { it > 0 }?.let { RegisteredProfile(viewer.optString("profileName", "Profile"), it.toString(), credential) }
}

internal suspend fun SourceConnection.isPairedAdult(): Boolean {
    val viewer = JSONObject(combinedRequest("GET", "/api/me"))
    return pairedAdult(viewer, "")?.id == owner.profileId
}

private fun JSONArray?.titles(): List<PhoneTitle> = buildList {
    if (this@titles == null) return@buildList
    for (index in 0 until minOf(this@titles.length(), 40)) {
        val row = this@titles.optJSONObject(index) ?: continue
        val id = row.optLong("id")
        val kind = row.optString("type")
        val title = row.optString("title")
        if (id <= 0 || kind !in setOf("movie", "episode") || title.isBlank()) continue
        add(PhoneTitle(
            id, kind, title, row.optLong("tmdbId").takeIf { it > 0 },
            row.optInt("season", -1).takeIf { it >= 0 }, row.optInt("episode", -1).takeIf { it >= 0 },
            (row.opt("resolution") as? String)?.takeIf(String::isNotBlank),
            row.optBoolean("watchlist"),
            row.optJSONObject("progress")?.let {
                LibraryProgress(it.optDouble("pos"), it.optDouble("duration"), it.optBoolean("watched"), it.optBoolean("resumable"))
            }?.takeIf { it.valid() },
        ))
    }
}

private suspend fun fetchPhoneTitles(session: SourceConnection, tab: PhoneTab, query: String): PhoneResults {
    if (!session.isPairedAdult()) throw IOException("Pair an unlocked adult device profile")
    return when (tab) {
        PhoneTab.Home -> {
            val home = JSONObject(session.combinedRequest("GET", "/api/home"))
            PhoneResults(
                home.optJSONArray("recentlyAdded").titles().ifEmpty { home.optJSONArray("movies").titles() },
                home.optJSONArray("continueWatching").titles(),
            )
        }
        PhoneTab.Search -> {
            val key = URLEncoder.encode(query, "UTF-8")
            val found = JSONObject(session.combinedRequest("GET", "/api/search?q=$key"))
            PhoneResults(found.optJSONArray("items").titles(), emptyList())
        }
        PhoneTab.Watchlist -> PhoneResults(
            JSONArray(session.combinedRequest("GET", "/api/watchlist")).titles(), emptyList(),
        )
    }
}

internal class PhoneLibraryReturn(
    val reopen: () -> Unit,
    val invalidate: () -> Unit,
    val close: () -> Unit,
)

internal fun MainActivity.showPhoneLibraries(
    sources: List<CombinedSource>,
    open: (CombinedSource, PhoneTitle, PhoneLibraryReturn) -> Unit,
): AlertDialog {
    val contents = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(20, 4, 20, 8)
    }
    val query = EditText(this).apply {
        hint = "Search selected libraries"
        setSingleLine(true)
        imeOptions = EditorInfo.IME_ACTION_SEARCH
    }
    val actions = LinearLayout(this)
    val items = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    val scroll = ScrollView(this).apply { addView(items) }
    val notice = TextView(this)
    contents.addView(query)
    contents.addView(actions)
    contents.addView(notice)
    contents.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
    val dialog = AlertDialog.Builder(this).setTitle("All libraries").setView(contents)
        .setNegativeButton("Close", null).setNeutralButton("Refresh", null).create()
    val results = linkedMapOf<String, CombinedResult<PhoneResults>>()
    val slots = Semaphore(3)
    val loads = mutableMapOf<String, Job>()
    val refreshes = mutableMapOf<String, Job>()
    var closed = false
    var rendering: Job? = null
    val pending = mutableMapOf<LibraryRef, Job>()
    var view: LibraryView<PhoneTitle>? = null
    var tab = PhoneTab.Home
    var filter = ""
    var revision = 0L
    var generation = 0L
    lateinit var retry: (CombinedSource) -> Unit
    lateinit var refreshOwner: (CombinedSource) -> Unit

    fun mainSection() = when (tab) {
        PhoneTab.Home -> "recent"
        PhoneTab.Search -> "results"
        PhoneTab.Watchlist -> "saved"
    }

    fun snapshot(): LibrarySnapshot<PhoneTitle> {
        val ordered = sources.mapNotNull { results[it.session.owner.serverId] }
        val rows = mapOf(
            "resume" to ordered.flatMap { r -> r.data?.continuing.orEmpty().map { it.libraryCard(r.source) } },
            mainSection() to ordered.flatMap { r -> r.data?.recent.orEmpty().map { it.libraryCard(r.source) } },
        )
        return LibrarySnapshot(sources, rows, tab.name.lowercase(java.util.Locale.ROOT), filter, generation)
    }

    lateinit var assemble: () -> Unit
    fun toggle(choice: LibraryVariant<PhoneTitle>, button: Button) {
        val owner = choice.reference
        if (owner in pending) return
        val expected = revision
        val source = choice.card.source
        val title = choice.card.item
        val action = LibraryAction(owner, !choice.saved)
        button.isEnabled = false
        notice.text = ""
        pending[owner] = lifecycleScope.launch {
            try {
                val session = source.session
                check(ownsCombinedSession(source) && session.isPairedAdult())
                check(dialog.isShowing && revision == expected && ownsCombinedSession(source))
                val current = generation
                check(snapshot().assemble(action).action == action)
                check(dialog.isShowing && revision == expected && generation == current && ownsCombinedSession(source))
                session.forMedia(owner.kind, owner.id).writeCombinedWatchlist(action.saved)
                if (!dialog.isShowing || revision != expected || !ownsCombinedSession(source)) return@launch
                val previous = results[owner.owner.serverId]
                previous?.data?.let { data ->
                    fun update(items: List<PhoneTitle>, remove: Boolean) = items.mapNotNull {
                        if (it.id != title.id || it.kind != title.kind) it
                        else if (remove) null else it.copy(saved = action.saved)
                    }
                    results[owner.owner.serverId] = previous.copy(data = data.copy(
                        recent = update(data.recent, tab == PhoneTab.Watchlist && !action.saved),
                        continuing = update(data.continuing, false),
                    ))
                }
                notice.text = if (action.saved) "Added to ${source.label} Watchlist." else "Removed from ${source.label} Watchlist."
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (dialog.isShowing && revision == expected) notice.text = "Couldn't update ${source.label} Watchlist."
            } finally {
                pending.remove(owner)
                button.isEnabled = true
                if (dialog.isShowing && revision == expected) assemble()
            }
        }
    }

    fun render() {
        val offset = scroll.scrollY
        items.removeAllViews()
        val ordered = sources.mapNotNull { results[it.session.owner.serverId] }
        fun row(text: String) = items.addView(TextView(this).apply { this.text = text; textSize = 16f })
        fun group(label: String, section: String) {
            val groups = view?.rows?.get(section).orEmpty()
            if (groups.isEmpty()) return
            row(label)
            for (group in groups) {
                val title = group.variants.first().card.item
                row(title.title + if (title.season != null && title.episode != null) " · S${title.season}E${title.episode}" else "")
                for (choice in group.variants) {
                    val (source, item) = choice.card
                    items.addView(Button(this).apply {
                        text = listOfNotNull(source.label, item.resolution).joinToString(" · ")
                        setOnClickListener {
                            val current = results[choice.reference.owner.serverId]?.data
                            val row = if (section == "resume") current?.continuing else current?.recent
                            if (ownsCombinedSession(source) && row.orEmpty().any { it.id == item.id && it.kind == item.kind }) {
                                dialog.hide()
                                val returning = PhoneLibraryReturn(
                                    reopen = {
                                        if (!closed && ownsCombinedSession(source)) {
                                            dialog.show()
                                            assemble()
                                            refreshOwner(source)
                                        } else dialog.dismiss()
                                    },
                                    invalidate = { if (!closed && dialog.isShowing) refreshOwner(source) },
                                    close = { if (!closed) dialog.dismiss() },
                                )
                                open(source, item, returning)
                            }
                        }
                    })
                    items.addView(Button(this).apply {
                        text = if (choice.saved) "Remove from ${source.label} Watchlist" else "Add to ${source.label} Watchlist"
                        isEnabled = choice.reference !in pending
                        setOnClickListener { toggle(choice, this) }
                    })
                }
            }
        }
        for (source in sources) {
            val state = results[source.session.owner.serverId]
            if (state == null) row("Loading ${source.label}…")
            else if (state.data == null) items.addView(Button(this).apply {
                text = "Retry ${source.label}"
                setOnClickListener { retry(source) }
            })
        }
        group("Continue watching", "resume")
        group(when (tab) {
            PhoneTab.Home -> "Recently added"
            PhoneTab.Search -> "Search results"
            PhoneTab.Watchlist -> "Watchlist"
        }, mainSection())
        if (ordered.size == sources.size && ordered.any { it.data != null } &&
            ordered.none { it.data?.let { data -> data.recent.isNotEmpty() || data.continuing.isNotEmpty() } == true }
        ) row("No titles in these libraries")
        scroll.post { if (dialog.isShowing) scroll.scrollTo(0, offset) }
    }

    assemble = {
        val current = ++generation
        val input = snapshot()
        rendering?.cancel()
        rendering = lifecycleScope.launch {
            try {
                val next = input.assemble()
                if (dialog.isShowing && current == generation) {
                    view = next
                    render()
                }
            } catch (e: LibraryBatchException) {
                if (dialog.isShowing && current == generation) notice.text = "Couldn't process these libraries."
            }
        }
    }

    fun load(source: CombinedSource) {
        val expected = revision
        val id = source.session.owner.serverId
        val mode = tab
        val term = filter
        loads[id]?.cancel()
        loads[id] = lifecycleScope.launch {
            combinedSources(listOf(source), slots) { fetchPhoneTitles(it, mode, term) }.collect { result ->
                if (!closed && expected == revision && ownsCombinedSession(result.source)) {
                    results[id] = result
                    if (dialog.isShowing) assemble()
                }
            }
        }
    }
    refreshOwner = { source ->
        val id = source.session.owner.serverId
        if (refreshes[id]?.isActive != true) refreshes[id] = lifecycleScope.launch {
            delay(120)
            if (!closed && dialog.isShowing && ownsCombinedSession(source)) load(source)
        }
    }
    retry = { source ->
        results.remove(source.session.owner.serverId)
        assemble()
        load(source)
    }
    fun refresh(mode: PhoneTab, term: String = "") {
        revision++
        loads.values.forEach { it.cancel() }
        loads.clear()
        refreshes.values.forEach { it.cancel() }
        refreshes.clear()
        tab = mode
        filter = term
        results.clear()
        view = null
        notice.text = ""
        render()
        assemble()
        sources.forEach(::load)
    }
    fun search() {
        val text = libraryQuery(query.text.toString())
        refresh(if (text.isBlank()) PhoneTab.Home else PhoneTab.Search, text)
    }
    fun button(label: String, tapped: () -> Unit) = actions.addView(Button(this).apply {
        text = label
        setOnClickListener { tapped() }
    })
    button("Home") { refresh(PhoneTab.Home) }
    button("Search") { search() }
    button("Watchlist") { refresh(PhoneTab.Watchlist) }
    query.setOnEditorActionListener { _, action, _ ->
        (action == EditorInfo.IME_ACTION_SEARCH).also { if (it) search() }
    }
    dialog.setOnDismissListener {
        closed = true
        loads.values.forEach { it.cancel() }
        refreshes.values.forEach { it.cancel() }
        rendering?.cancel()
        pending.values.toList().forEach { it.cancel() }
    }
    dialog.show()
    dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener { sources.forEach(refreshOwner) }
    dialog.window?.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    refresh(PhoneTab.Home)
    return dialog
}
