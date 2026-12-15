package com.nerdflix.tv

import android.content.Context

/** Layout is specific to a TV, separate from synced profile settings. */
internal class TvPresentation(context: Context, owner: Api.PlaybackOwner) {
    private val prefs = context.getSharedPreferences("tv_layout", Context.MODE_PRIVATE)
    private val key = owner.connection?.owner?.let { "coverflow/" + it.serverId + "/" + it.profileId } ?: "coverflow"
    var coverflow: Boolean
        get() = prefs.getBoolean(key, false)
        set(value) { prefs.edit().putBoolean(key, value).apply() }
}
