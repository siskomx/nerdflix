package com.nerdflix.tv

import android.content.Context
import androidx.compose.runtime.mutableStateMapOf
import com.nerdflix.host.LibraryNative
import java.security.MessageDigest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

private fun liveDecision(action: String, op: String, fields: JsonObjectBuilder.() -> Unit) =
    if (!LibraryNative.available()) null else runCatching {
        val request = buildJsonObject {
            put("version", 1)
            put("generation", 0)
            put("op", action)
            put("request", buildJsonObject { put("op", op); fields() })
        }
        LibraryNative.batch(request.toString())?.let { response ->
            Json.parseToJsonElement(response).jsonObject["result"]
        }
    }.getOrNull()

private fun Iterable<Int>.ids() = JsonArray(map(::JsonPrimitive))

private fun kotlinx.serialization.json.JsonElement?.asIds() =
    (this as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.intOrNull }

internal data class LiveProfile(val server: String, val profile: String)

internal fun Api.PlaybackOwner.liveProfile(): LiveProfile? {
    connection?.owner?.let { return LiveProfile(it.serverId, it.profileId) }
    val server = origins.firstOrNull() ?: return null
    if (credential.isBlank()) return null
    val fingerprint = MessageDigest.getInstance("SHA-256").digest(credential.toByteArray())
        .joinToString("") { "%02x".format(it) }
    return LiveProfile(server, fingerprint)
}

internal object LiveHistory {
    private val changes = mutableStateMapOf<LiveProfile, List<Int>>()
    private fun prefs(context: Context) = context.getSharedPreferences("live", Context.MODE_PRIVATE)
    // The old origin-only history cannot identify which profile watched an entry.
    private fun key(profile: LiveProfile) =
        "recentLiveV2|" + JsonArray(listOf(JsonPrimitive(profile.server), JsonPrimitive(profile.profile)))

    fun ids(context: Context, owner: Api.PlaybackOwner): List<Int> {
        val profile = owner.liveProfile() ?: return emptyList()
        return changes[profile] ?: prefs(context).getString(key(profile), "").orEmpty()
            .split(',').mapNotNull { it.toIntOrNull() }
    }

    fun push(context: Context, owner: Api.PlaybackOwner, current: Int) {
        val profile = owner.liveProfile() ?: return
        val local = ids(context, owner)
        val result = liveDecision("live_history", "push") {
            put("local", local.ids())
            put("current", current)
        } ?: return
        val updated = result.asIds()
        if (updated == local) return
        changes[profile] = updated
        prefs(context).edit().putString(key(profile), updated.joinToString(",")).apply()
    }

    fun candidates(server: List<Int>, local: List<Int>): List<Int> =
        liveDecision("live_history", "candidates") {
            put("server", server.ids())
            put("local", local.ids())
        }?.asIds() ?: server
}

internal data class LiveChoice(val id: Int, val group: String? = null, val number: Int = 0, val label: String = "")
internal fun LiveChannel.choice() = LiveChoice(id, group, number, label)
internal data class LiveView(val visible: List<Int>, val selected: Int?)
internal data class LiveZap(val previous: Int? = null, val next: Int? = null, val nextMode: String = "All")

internal object LiveSelection {
    private fun Iterable<LiveChoice>.choices() = JsonArray(map { c ->
        buildJsonObject {
            put("id", c.id)
            if (c.group != null) put("group", c.group)
            put("number", c.number)
            put("label", c.label)
        }
    })

    private fun JsonObjectBuilder.favourites(favourites: Collection<String>) {
        put("favourites", JsonArray(favourites.map(::JsonPrimitive)))
    }

    fun categories(channels: List<LiveChoice>, facets: List<String> = emptyList()): List<String> =
        (liveDecision("live_channels", "categories") {
            put("channels", channels.choices())
            put("facets", JsonArray(facets.map(::JsonPrimitive)))
        } as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }

    fun view(channels: List<LiveChoice>, category: String, favourites: Collection<String>, recent: List<Int>, current: Int? = null): LiveView {
        val result = liveDecision("live_channels", "view") {
            put("channels", channels.choices())
            put("category", category)
            favourites(favourites)
            put("recent", recent.ids())
            if (current != null) put("current", current)
        }?.jsonObject
        return if (result != null) LiveView(result["visible"].asIds(), (result["selected"] as? JsonPrimitive)?.intOrNull)
            else LiveView(channels.map { it.id }, current ?: channels.firstOrNull()?.id)
    }

    fun zap(channels: List<LiveChoice>, mode: String, favourites: Collection<String>, current: Int): LiveZap {
        val result = liveDecision("live_channels", "zap") {
            put("channels", channels.choices())
            put("mode", mode)
            favourites(favourites)
            put("current", current)
        }?.jsonObject ?: return LiveZap()
        return LiveZap(
            (result["previous"] as? JsonPrimitive)?.intOrNull,
            (result["next"] as? JsonPrimitive)?.intOrNull,
            (result["next_mode"] as? JsonPrimitive)?.contentOrNull ?: "All",
        )
    }

    fun number(channels: List<LiveChoice>, typed: String, current: Int, previous: List<Int>): Int? =
        (liveDecision("live_channels", "number") {
            put("channels", channels.choices())
            put("typed", typed)
            put("current", current)
            put("previous", previous.ids())
        } as? JsonPrimitive)?.intOrNull
}
