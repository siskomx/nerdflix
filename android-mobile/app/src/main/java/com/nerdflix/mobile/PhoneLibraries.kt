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
import com.nerdflix.host.combinedMediaKey
import com.nerdflix.host.combinedRequest
import com.nerdflix.host.combinedSources
import java.io.IOException
import java.net.URLEncoder
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import org.json.JSONArray
import org.json.JSONObject

internal data class PhoneTitle(
    val id: Int, val kind: String, val title: String, val tmdbId: Long?,
    val season: Int?, val episode: Int?, val resolution: String?,
) {
    fun groupKey(source: CombinedSource) =
        combinedMediaKey(source.session.owner.serverId, kind, id.toString(), tmdbId, season, episode)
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
        val id = row.optInt("id")
        val kind = row.optString("type")
        val title = row.optString("title")
        if (id <= 0 || kind !in setOf("movie", "episode") || title.isBlank()) continue
        add(PhoneTitle(
            id, kind, title, row.optLong("tmdbId").takeIf { it > 0 },
            row.optInt("season", -1).takeIf { it >= 0 }, row.optInt("episode", -1).takeIf { it >= 0 },
            (row.opt("resolution") as? String)?.takeIf(String::isNotBlank),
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

internal fun MainActivity.showPhoneLibraries(
    sources: List<CombinedSource>,
    open: (CombinedSource, PhoneTitle) -> Unit,
) {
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
    contents.addView(query)
    contents.addView(actions)
    contents.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
    val dialog = AlertDialog.Builder(this).setTitle("All libraries").setView(contents)
        .setNegativeButton("Close", null).create()
    val results = linkedMapOf<String, CombinedResult<PhoneResults>>()
    val slots = Semaphore(3)
    var requests: Job? = null
    var retries = mutableListOf<Job>()
    var tab = PhoneTab.Home
    var filter = ""
    var revision = 0
    lateinit var retry: (CombinedSource) -> Unit

    fun render() {
        items.removeAllViews()
        val ordered = sources.mapNotNull { results[it.session.owner.serverId] }
        fun row(text: String) = items.addView(TextView(this).apply { this.text = text; textSize = 16f })
        fun group(label: String, choose: (PhoneResults) -> List<PhoneTitle>) {
            val choices = ordered.flatMap { result -> result.data?.let(choose).orEmpty().map { result.source to it } }
            if (choices.isEmpty()) return
            row(label)
            for (entries in choices.groupBy { (source, item) -> item.groupKey(source) }.values) {
                val title = entries.first().second
                row(title.title + if (title.season != null && title.episode != null) " · S${title.season}E${title.episode}" else "")
                for ((source, item) in entries) items.addView(Button(this).apply {
                    text = listOfNotNull(source.label, item.resolution).joinToString(" · ")
                    setOnClickListener { dialog.dismiss(); open(source, item) }
                })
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
        group("Continue watching", PhoneResults::continuing)
        group(when (tab) {
            PhoneTab.Home -> "Recently added"
            PhoneTab.Search -> "Search results"
            PhoneTab.Watchlist -> "Watchlist"
        }, PhoneResults::recent)
        if (ordered.size == sources.size && ordered.any { it.data != null } &&
            ordered.none { it.data?.let { data -> data.recent.isNotEmpty() || data.continuing.isNotEmpty() } == true }
        ) row("No titles in these libraries")
    }

    fun load(selected: List<CombinedSource>): Job {
        val generation = revision
        val mode = tab
        val term = filter
        return lifecycleScope.launch {
            combinedSources(selected, slots) { fetchPhoneTitles(it, mode, term) }.collect { result ->
                if (dialog.isShowing && generation == revision) {
                    results[result.source.session.owner.serverId] = result
                    render()
                }
            }
        }
    }
    retry = { source ->
        results.remove(source.session.owner.serverId)
        render()
        retries.add(load(listOf(source)))
    }
    fun refresh(mode: PhoneTab, term: String = "") {
        revision++
        requests?.cancel()
        retries.forEach { it.cancel() }
        retries.clear()
        tab = mode
        filter = term
        results.clear()
        render()
        requests = load(sources)
    }
    fun search() {
        val text = query.text.toString().trim()
        if (text.isNotEmpty()) refresh(PhoneTab.Search, text)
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
        requests?.cancel()
        retries.forEach { it.cancel() }
    }
    dialog.show()
    dialog.window?.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    refresh(PhoneTab.Home)
}
