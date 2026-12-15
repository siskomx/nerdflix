package com.nerdflix.tv

import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.decodeFromJsonElement

@Serializable
data class HomeSection(val source: String, val title: String, val featured: Boolean = false)

@Serializable
data class ContinueExtra(val type: String, val id: Int, val title: String, val sub: String, val href: String, val pct: Double) {
    val key get() = "$type/$id"
    internal val destination get() = href.takeIf { (type == "book" || type == "podcast") && it.startsWith("#/$type/") }
        ?.removePrefix("#/$type/")?.toIntOrNull()?.takeIf { it > 0 }
}

data class HomeRow(
    val key: String,
    val title: String,
    val items: List<Item> = emptyList(),
    val shows: List<Show> = emptyList(),
    val extras: List<ContinueExtra> = emptyList(),
)

data class Home(val rows: List<HomeRow>, val lead: List<Item>, val spotlightId: Int? = null)

// A section can expand into several rows. Keep focus keyed by identity even when titles repeat.
fun buildHome(layout: List<HomeSection>, media: Map<String, List<Item>>, shows: List<Show>,
              because: List<Because>, collections: List<ListDetail>, extras: List<ContinueExtra> = emptyList()): Home {
    val rows = mutableListOf<HomeRow>()
    val lead = mutableListOf<Item>()
    for (section in layout.distinctBy { it.source }) {
        val key = section.source
        fun add(id: String, title: String, items: List<Item>) {
            if (items.isNotEmpty()) rows += HomeRow(id, title, items.distinctBy { it.id })
        }
        when (key) {
            "shows" -> if (shows.isNotEmpty()) rows += HomeRow(key, section.title, shows = shows)
            "because" -> because.forEachIndexed { index, group ->
                add("$key/$index", section.title.replace("{title}", group.because), group.items)
            }
            "collections" -> collections.forEach { group ->
                add("$key/${group.id}", section.title.replace("{title}", group.name), group.items)
            }
            else -> {
                val items = media[key].orEmpty()
                if (section.featured) lead += items
                val continued = if (key == "continueWatching") extras.filter { it.destination != null }.distinctBy { it.key } else emptyList()
                if (items.isNotEmpty() || continued.isNotEmpty()) {
                    rows += HomeRow(key, section.title, items = items.distinctBy { it.id }, extras = continued)
                }
            }
        }
    }
    return Home(rows, lead.distinctBy { it.id }.take(12))
}

internal fun homeLayout(json: Json, data: JsonObject, fallback: List<HomeSection>): List<HomeSection> =
    try {
        data["layout"]?.let { json.decodeFromJsonElement<List<HomeSection>>(it) } ?: fallback
    } catch (_: SerializationException) {
        fallback
    }

private inline fun <reified T> Json.homeItems(data: JsonObject, source: String): List<T> =
    (data[source] as? JsonArray).orEmpty().mapNotNull {
        try {
            decodeFromJsonElement<T>(it)
        } catch (_: SerializationException) {
            null
        }
    }

internal fun decodeHome(json: Json, data: JsonObject, layout: List<HomeSection>, collections: List<ListDetail>): Home {
    val media = layout.map { it.source }.filterNot { it in setOf("shows", "because", "collections") }
        .associateWith { json.homeItems<Item>(data, it) }
    return buildHome(layout, media, json.homeItems(data, "shows"), json.homeItems(data, "because"), collections, json.homeItems(data, "continueExtras"))
        .copy(spotlightId = (data["spotlightId"] as? JsonPrimitive)?.intOrNull)
}
