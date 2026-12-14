package com.nerdflix.tv

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.nerdflix.host.browserAddress
import java.io.IOException
import java.security.MessageDigest
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json

private enum class BookmarkAccess { Loading, Profile, Local, Offline, Unavailable }

internal class TvBookmarks(context: Context, private val owner: Api.PlaybackOwner) {
    private val prefs = context.getSharedPreferences("profile_bookmarks", Context.MODE_PRIVATE)
    private val cacheKey = owner.connection?.owner?.let { "${it.serverId}/${it.profileId}" }
        ?: MessageDigest.getInstance("SHA-256")
            .digest((owner.origins.sorted().joinToString("\n") + "\n" + owner.credential).toByteArray())
            .joinToString("") { "%02x".format(it) }
    private var access by mutableStateOf(BookmarkAccess.Loading)
    var marks by mutableStateOf<List<TvBookmark>>(emptyList())
        private set
    var busy by mutableStateOf(false)
        private set
    var message by mutableStateOf("")
        private set
    val synchronized: Boolean get() = access == BookmarkAccess.Profile
    val editable: Boolean get() = access == BookmarkAccess.Profile || access == BookmarkAccess.Local

    suspend fun refresh() {
        if (busy || owner.credential.isBlank()) return
        busy = true
        message = ""
        try {
            rememberMarks(Api.bookmarks(owner))
            access = BookmarkAccess.Profile
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            // Both TV transports report non-success responses as "HTTP <status>".
            when {
                error.message == "HTTP 404" -> {
                    marks = cached()
                    access = BookmarkAccess.Local
                    message = "Bookmarks are saved on this TV for this profile."
                }
                error is IOException && error.message?.startsWith("HTTP ") != true -> {
                    marks = cached()
                    access = BookmarkAccess.Offline
                    message = "Can't reach the server. Saved bookmarks are read-only."
                }
                else -> {
                    marks = emptyList()
                    access = BookmarkAccess.Unavailable
                    message = "Bookmarks are unavailable for this profile."
                }
            }
        } finally {
            busy = false
        }
    }

    suspend fun replace(updated: List<TvBookmark>): Boolean {
        if (busy || !editable) return false
        if (updated.size > 200) {
            message = "This profile already has 200 bookmarks."
            return false
        }
        busy = true
        message = ""
        return try {
            if (synchronized) Api.saveBookmarks(owner, updated)
            rememberMarks(updated)
            message = if (synchronized) "Bookmarks saved." else "Bookmarks saved on this TV."
            true
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            message = "Couldn't save bookmarks."
            false
        } finally {
            busy = false
        }
    }

    private fun cached(): List<TvBookmark> = runCatching {
        Json.decodeFromString<List<TvBookmark>>(prefs.getString(cacheKey, null).orEmpty())
    }.getOrDefault(emptyList())

    private fun rememberMarks(updated: List<TvBookmark>) {
        marks = updated
        prefs.edit().putString(cacheKey, Json.encodeToString(updated)).apply()
    }
}

internal fun bookmarkAddress(raw: String): String? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null
    val address = if ("://" in trimmed) trimmed else "https://$trimmed"
    if (address.length > 2_000 || address.any(Char::isISOControl)) return null
    return browserAddress(address)
}
