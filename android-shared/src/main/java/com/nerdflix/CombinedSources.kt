package com.nerdflix.host

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.cancellation.CancellationException

data class CombinedSource(val label: String, val session: SourceConnection)
data class CombinedResult<T>(val source: CombinedSource, val data: T?)

fun combinedMediaKey(source: String, kind: String, id: String, tmdbId: Long?, season: Int?, episode: Int?): String {
    if (tmdbId != null && tmdbId > 0) {
        if (kind == "movie") return "movie:$tmdbId"
        if (kind == "episode" && season != null && episode != null) return "episode:$tmdbId:$season:$episode"
    }
    return "source:$source:$kind:$id"
}

// Deliver each result as soon as its own request ends. Never delegate one
// server's credential or transfer a failed request to a different origin.
fun <T : Any> combinedSources(
    selected: List<CombinedSource>,
    slots: Semaphore = Semaphore(3),
    load: suspend (SourceConnection) -> T,
): Flow<CombinedResult<T>> = channelFlow {
    for (source in selected.distinctBy { it.session.owner.serverId }) {
        launch {
            slots.withPermit {
                val result = try {
                    withTimeoutOrNull(6500) { withContext(Dispatchers.IO) { load(source.session) } }
                } catch (error: CancellationException) {
                    throw error
                } catch (_: Exception) {
                    null
                }
                send(CombinedResult(source, result))
            }
        }
    }
}
