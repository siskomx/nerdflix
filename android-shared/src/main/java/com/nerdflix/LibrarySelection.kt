package com.nerdflix.host

import org.json.JSONArray
import org.json.JSONObject

internal enum class LibraryMode(val wireName: String) {
    CLIENT("client"), SERVER("server"), MESH("mesh")
}

internal fun selectLibrarySources(
    mode: LibraryMode,
    sources: List<RegisteredServer>,
    selected: Collection<String>,
    authenticated: (RegisteredServer) -> Boolean,
): List<String>? {
    // Keep the existing client-only selector on builds without the Rust JNI library.
    fun clientFallback() = if (mode == LibraryMode.CLIENT) selected.filter { id ->
        sources.any { it.id == id && !it.local && authenticated(it) }
    } else null
    if (!LibraryNative.available()) return clientFallback()

    val running = HostEntry.runningHost.value
    val request = JSONObject().put("version", 1).put("generation", 0)
        .put("op", "library_selection").put("mode", mode.wireName)
        .put("running", running?.let { JSONObject().put("id", it.id).put("origin", it.origin) })
        .put("selected", JSONArray(selected))
        .put("sources", JSONArray(sources.map {
            JSONObject().put("id", it.id).put("origin", it.origin).put("local", it.local)
                .put("authenticated", authenticated(it))
        }))
    return runCatching {
        val result = JSONObject(LibraryNative.batch(request.toString()) ?: return clientFallback())
        val ids = result.optJSONArray("result") ?: return clientFallback()
        if (mode != LibraryMode.CLIENT && running != HostEntry.runningHost.value) return null
        (0 until ids.length()).map(ids::getString)
    }.getOrElse { clientFallback() }
}
