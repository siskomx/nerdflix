package com.nerdflix.tv

import android.content.Context
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

@Serializable
internal data class MenuLayout(val pinned: List<String>, val start: String)

@Serializable
internal data class MenuProfile(val sections: List<List<String>>, val layout: MenuLayout?)

internal class TvMenu(context: Context, private val owner: Api.PlaybackOwner, profile: Int, data: MenuProfile) {
    private val prefs = context.getSharedPreferences("navigation", Context.MODE_PRIVATE)
    private val key = (Api.selectedServer()?.id ?: owner.origins.firstOrNull()).toString() + ":" + profile
    val labels = data.sections.associate { it[0] to it[1] }
    val defaults = MenuLayout(listOf("movies", "shows", "tv", "libraries", "browser"), "home")
    private var shared by mutableStateOf(data.layout)
    var overridden by mutableStateOf(prefs.contains(key))
        private set
    private var local by mutableStateOf(prefs.getString(key, null)?.let { raw ->
        runCatching { Json.decodeFromString<MenuLayout?>(raw) }.getOrNull()?.takeIf { layout ->
            layout.pinned.all { it in labels } && (layout.start == "home" || layout.start in labels)
        }
    })
    val layout get() = if (overridden) local else shared
    fun route(id: String) = when (id) {
        "tv" -> "TV"
        "shows" -> "Shows"
        "libraries" -> "Library"
        else -> labels[id] ?: "Home"
    }
    fun top(): Map<String, String>? = layout?.let { menu ->
        buildMap {
            put("Home", "Home")
            for (id in menu.pinned.take(4)) put(route(id), labels.getValue(id))
            put("More", "More")
        }
    }

    suspend fun save(value: MenuLayout?, device: Boolean, follow: Boolean) {
        if (!device && !follow) shared = Api.saveNavigation(owner, value).layout
        val edit = prefs.edit()
        if (device) edit.putString(key, Json.encodeToString(value))
        else edit.remove(key)
        edit.apply()
        overridden = device
        local = value
    }
}

@Composable
internal fun MoreSections(menu: TvMenu, open: (String) -> Unit) {
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = TvDesign.gutter),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        item { TvSettingsDescription("More") }
        val pinned = menu.layout?.pinned.orEmpty()
        for (id in pinned.drop(4) + (menu.labels.keys - pinned.toSet())) {
            item(key = id) {
                TvSettingsChoice(menu.labels.getValue(id), modifier = Modifier.fillMaxWidth(), alignStart = true) {
                    open(menu.route(id))
                }
            }
        }
    }
}

@Composable
internal fun MenuEditor(menu: TvMenu, save: (MenuLayout?, Boolean, Boolean) -> Unit) {
    var expanded by remember(menu) { mutableStateOf(false) }
    var draft by remember(menu, menu.layout) { mutableStateOf(menu.layout ?: menu.defaults) }
    var device by remember(menu, menu.overridden) { mutableStateOf(menu.overridden) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        TvSettingsChoice("Customize navigation", expanded) { expanded = !expanded }
        if (!expanded) return@Column
        TvSettingsDescription("Home stays first. The first four shortcuts appear on TV. Find the rest in More.")
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TvSettingsChoice("All devices", !device) { device = false }
            TvSettingsChoice("This TV only", device) { device = true }
            if (menu.overridden) TvSettingsChoice("Use profile") { save(null, false, true) }
        }
        val starts = listOf("home") + menu.labels.keys
        TvSettingsChoice("Start on: " + (menu.labels[draft.start] ?: "Home")) {
            draft = draft.copy(start = starts[(starts.indexOf(draft.start) + 1) % starts.size])
        }
        TvSettingsDescription("Nerdflix opens on this screen each time it starts.")
        val pins = draft.pinned
        TvSettingsDescription((listOf("Home") + pins.take(4).map { menu.labels.getValue(it) } + "More").joinToString("  ·  "))
        for (id in pins + (menu.labels.keys - pins.toSet())) {
            val index = pins.indexOf(id)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TvSettingsChoice(menu.labels.getValue(id), index >= 0, Modifier.weight(1f), alignStart = true) {
                    draft = draft.copy(pinned = if (index < 0) pins + id else pins - id)
                }
                if (index >= 0) for (delta in listOf(-1, 1)) {
                    if (index + delta in pins.indices) TvSettingsChoice(if (delta < 0) "Earlier" else "Later") {
                        draft = draft.copy(pinned = pins.toMutableList().apply {
                            removeAt(index)
                            add(index + delta, id)
                        })
                    }
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TvSettingsChoice("Save navigation") { save(draft, device, false) }
            TvSettingsChoice("Restore defaults") {
                draft = menu.defaults
                save(null, device, false)
            }
        }
    }
}
