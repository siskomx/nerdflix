package com.nerdflix.tv

import com.nerdflix.host.combinedRequest

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import com.nerdflix.host.SourceConnection
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

private fun SourceConnection.watchlistMediaId(): Int =
    requireNotNull(owner.mediaId.toIntOrNull()?.takeIf { it > 0 })

internal suspend fun SourceConnection.readCombinedWatchlist(): Boolean {
    val media = combinedRequest("GET", "/api/media/${watchlistMediaId()}")
    return Json.parseToJsonElement(media).jsonObject.getValue("watchlist").jsonPrimitive.boolean
}

internal suspend fun SourceConnection.writeCombinedWatchlist(saved: Boolean) {
    val body = combinedRequest(if (saved) "PUT" else "DELETE", "/api/watchlist/${watchlistMediaId()}", if (saved) "{}" else null)
    check(Json.parseToJsonElement(body).jsonObject.getValue("ok").jsonPrimitive.boolean)
}

@Composable
internal fun CombinedWatchlistDialog(
    title: String,
    source: String,
    session: SourceConnection,
    onClose: () -> Unit,
    onChanged: (Boolean) -> Unit,
) {
    var saved by remember(session) { mutableStateOf<Boolean?>(null) }
    var error by remember(session) { mutableStateOf<String?>(null) }
    var loading by remember(session) { mutableStateOf(true) }
    var retry by remember(session) { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(session, retry) {
        loading = true
        error = null
        try {
            saved = session.readCombinedWatchlist()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            error = "Couldn't load this library's watchlist."
        } finally {
            loading = false
        }
    }
    Dialog(onDismissRequest = onClose) {
        Surface {
            Column(Modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(title)
                Text(source)
                if (loading) Text("Contacting $source…")
                error?.let { Text(it) }
                val status = saved
                if (status != null) {
                    Button(enabled = !loading, onClick = {
                        if (!loading) {
                            loading = true
                            error = null
                            scope.launch {
                                try {
                                    session.writeCombinedWatchlist(!status)
                                    onChanged(!status)
                                    onClose()
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (_: Exception) {
                                    error = "Couldn't update this library's watchlist."
                                } finally {
                                    loading = false
                                }
                            }
                        }
                    }) { Text(if (status) "Remove from watchlist" else "Add to watchlist") }
                } else if (!loading) {
                    Pill("Retry") { retry++ }
                }
                Pill("Close", onClick = onClose)
            }
        }
    }
}
