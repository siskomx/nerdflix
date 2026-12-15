package com.nerdflix.tv

import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.serialization.Serializable
import java.util.UUID

@Serializable internal data class ConnectMedia(val kind: String, val id: Int, val start: Double = 0.0)
@Serializable internal data class ConnectTrack(val index: Int, val label: String)
@Serializable internal data class ConnectState(
    val title: String? = null,
    val position: Double? = null,
    val duration: Double? = null,
    val paused: Boolean? = null,
    val volume: Float? = null,
    val media: ConnectMedia? = null,
    val audio: List<ConnectTrack> = emptyList(),
    val subtitles: List<ConnectTrack> = emptyList(),
)
@Serializable internal data class ConnectCommand(
    val id: String,
    val action: String,
    val url: String? = null,
    val media: ConnectMedia? = null,
    val value: Double? = null,
    val text: String? = null,
)
@Serializable internal data class ConnectAck(val id: String, val ok: Boolean)
@Serializable internal data class ConnectResponse(val id: String, val command: ConnectCommand? = null)
@Serializable internal data class ConnectPoll(
    val key: String,
    val name: String,
    val kind: String,
    val capabilities: List<String>,
    val state: ConnectState,
    val ack: ConnectAck? = null,
)

internal class TvReceiver {
    private val key = UUID.randomUUID().toString().replace("-", "")
    var playerState: (() -> ConnectState)? = null
    var playerCommand: (suspend (ConnectCommand) -> Boolean)? = null

    suspend fun listen(
        lifecycle: Lifecycle,
        owner: Api.PlaybackOwner,
        name: () -> String,
        command: suspend (ConnectCommand) -> Boolean,
    ) {
        var ack: ConnectAck? = null
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                try {
                    val poll = ConnectPoll(key, name(), "tv",
                        listOf("open", "play", "controls", "text", "tracks", "channel"),
                        playerState?.invoke() ?: ConnectState(), ack)
                    val next = Api.connectPoll(owner, poll).command
                    if (next != null && next.id != ack?.id) {
                        val ok = try { command(next) }
                        catch (e: CancellationException) { throw e }
                        catch (_: Exception) { false }
                        ack = ConnectAck(next.id, ok)
                        continue // Confirm now instead of waiting for the next idle poll.
                    } else if (next == null) {
                        ack = null
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) { }
                delay(2_000)
            }
        }
    }
}
