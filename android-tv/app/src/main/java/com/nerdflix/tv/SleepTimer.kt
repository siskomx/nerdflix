package com.nerdflix.tv

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/** Lives outside the player, so the timer runs on into the next episode. */
internal object SleepTimer {
    const val THIS_TITLE = -1
    var minutes by mutableStateOf(0)
        private set
    var until = 0L // elapsedRealtime
        private set

    fun set(choice: Int, now: Long) {
        minutes = choice
        until = now + choice * 60_000L
    }

    fun clear() { minutes = 0 }

    /** Milliseconds to wait, or null when no clock is running. */
    fun left(now: Long): Long? = if (minutes > 0) (until - now).coerceAtLeast(0) else null
}
