package com.nerdflix.tv

import android.annotation.SuppressLint
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.media.tv.TvContract.WatchNextPrograms as Next
import android.net.Uri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** The "Continue watching" row on the Android TV home screen. */
@SuppressLint("RestrictedApi")
internal object WatchNext {
    private val writes = Mutex()

    /** What a press on the home screen asks for. The profile is part of it: another one must not play it. */
    data class Request(val server: String, val profile: String, val id: Int)

    fun request(intent: Intent?): Request? {
        val uri = intent?.data?.takeIf { it.scheme == "nerdflix" && it.host == "play" } ?: return null
        return Request(uri.getQueryParameter("server") ?: return null, uri.getQueryParameter("profile") ?: return null,
            uri.lastPathSegment?.toIntOrNull() ?: return null)
    }

    private fun link(context: Context, owner: com.nerdflix.host.MediaOwner, id: Int): String {
        val uri = Uri.Builder().scheme("nerdflix").authority("play").appendPath(id.toString())
            .appendQueryParameter("server", owner.serverId).appendQueryParameter("profile", owner.profileId).build()
        return Intent(Intent.ACTION_VIEW, uri, context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .toUri(Intent.URI_INTENT_SCHEME)
    }

    /** Replaces the row with [items]. A device without the TV provider, such as a phone, keeps none. */
    suspend fun show(context: Context, owner: Api.PlaybackOwner, items: List<Item>) = withContext(Dispatchers.IO) {
        val source = owner.connection?.owner
        writes.withLock {
            runCatching {
                val resolver = context.contentResolver
                val removed = mutableMapOf<String, Pair<Long, Long>>() // removed on the home screen: title to row and position
                resolver.query(Next.CONTENT_URI, arrayOf(Next._ID, Next.COLUMN_INTERNAL_PROVIDER_ID, Next.COLUMN_BROWSABLE,
                    Next.COLUMN_LAST_PLAYBACK_POSITION_MILLIS), null, null, null)?.use { rows ->
                    while (rows.moveToNext()) if (rows.getInt(2) == 0) removed[rows.getString(1).orEmpty()] = rows.getLong(0) to rows.getLong(3)
                }
                val wanted = if (source == null) emptyList() else items.filter { it.type == "movie" || it.type == "episode" }.take(10)
                val keys = wanted.associateBy { "${source!!.serverId}/${source.profileId}/${it.id}" }
                // Someone who removed a title does not want it back until they watch more of it.
                val stay = removed.filter { (key, row) -> keys[key]?.let { it.position() == row.second } == true }
                resolver.query(Next.CONTENT_URI, arrayOf(Next._ID), null, null, null)?.use { rows ->
                    while (rows.moveToNext()) rows.getLong(0).let { row ->
                        if (stay.values.none { it.first == row }) resolver.delete(ContentUris.withAppendedId(Next.CONTENT_URI, row), null, null)
                    }
                }
                val now = System.currentTimeMillis()
                keys.entries.filter { it.key !in stay }.forEachIndexed { index, (key, item) ->
                    resolver.insert(Next.CONTENT_URI, ContentValues().apply {
                        put(Next.COLUMN_TYPE, if (item.season == null) Next.TYPE_MOVIE else Next.TYPE_TV_EPISODE)
                        put(Next.COLUMN_WATCH_NEXT_TYPE, if (item.nextUp) Next.WATCH_NEXT_TYPE_NEXT else Next.WATCH_NEXT_TYPE_CONTINUE)
                        put(Next.COLUMN_LAST_ENGAGEMENT_TIME_UTC_MILLIS, now - index * 1000L) // keeps the server's order
                        put(Next.COLUMN_TITLE, item.title)
                        item.season?.let { put(Next.COLUMN_SEASON_DISPLAY_NUMBER, it.toString()) }
                        item.episode?.let { put(Next.COLUMN_EPISODE_DISPLAY_NUMBER, it.toString()) }
                        item.overview?.let { put(Next.COLUMN_SHORT_DESCRIPTION, it.take(250)) }
                        // The launcher does not load pictures from a plain http server. These paths are TMDB's own.
                        val wide = item.backdrop != null
                        (item.backdrop ?: item.poster)?.let { put(Next.COLUMN_POSTER_ART_URI, "https://image.tmdb.org/t/p/w780/" + it.trimStart('/')) }
                        put(Next.COLUMN_POSTER_ART_ASPECT_RATIO, if (wide) Next.ASPECT_RATIO_16_9 else Next.ASPECT_RATIO_2_3)
                        put(Next.COLUMN_LAST_PLAYBACK_POSITION_MILLIS, item.position())
                        item.duration?.let { put(Next.COLUMN_DURATION_MILLIS, (it * 1000).toLong()) }
                        put(Next.COLUMN_INTERNAL_PROVIDER_ID, key)
                        put(Next.COLUMN_INTENT_URI, link(context, source!!, item.id))
                    })
                }
            }.onFailure { android.util.Log.w("Nerdflix", "The home screen row was not updated", it) }
        }
        Unit
    }

    private fun Item.position() = if (nextUp) 0L else ((progress?.pos ?: 0.0) * 1000).toLong()
}
