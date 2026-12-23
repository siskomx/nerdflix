package com.nerdflix.tv

/** What each screen showed last, for this profile only. Back draws it at once while the screen loads again. */
internal object ScreenCache {
    private var token = ""
    private val kept = object : LinkedHashMap<String, Any>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Any>) = size > 24
    }

    @Suppress("UNCHECKED_CAST")
    fun <T> get(key: Any, profile: String = Api.token): T? {
        if (profile != token) { kept.clear(); token = profile }
        return (key as? String)?.let(kept::get) as T?
    }

    /** [profile] is the one that asked. An answer that arrives after a profile change is not kept. */
    fun put(key: Any, value: Any?, profile: String) {
        if (key is String && value != null && profile == Api.token && profile == token) kept[key] = value
    }
}
