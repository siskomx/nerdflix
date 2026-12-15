package com.nerdflix.tv

import android.os.SystemClock
import kotlinx.serialization.Serializable

@Serializable
internal data class TvConnectDevice(
    val id: String,
    val name: String,
    val kind: String,
    val capabilities: List<String> = emptyList(),
    @kotlinx.serialization.Transient val companion: Boolean = false,
) {
    val label: String
        get() = when {
            companion -> "$name (Roku app)"
            kind == "roku" -> "$name (Roku via AirPlay)"
            kind == "airplay" -> "$name (AirPlay)"
            else -> "$name (DLNA)"
        }

    fun supports(action: String): Boolean =
        if (companion) "controls" in capabilities else action in capabilities
}

@Serializable internal data class TvConnectDevices(val devices: List<TvConnectDevice> = emptyList())
@Serializable internal data class TvConnectResult(val ok: Boolean)
@Serializable internal data class TvConnectReceipt(val id: String)
@Serializable internal data class TvConnectStatus(val status: String)

internal data class TvConnectPlayback(
    val device: TvConnectDevice,
    val start: Double,
    val paused: Boolean = false,
    val updatedAt: Long = SystemClock.elapsedRealtime(),
) {
    fun position(): Double = start + if (paused) 0.0 else (SystemClock.elapsedRealtime() - updatedAt) / 1000.0
}
