package com.nerdflix.tv

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.tv.material3.Surface
import androidx.tv.material3.Text
import com.nerdflix.host.CombinedHttpError
import com.nerdflix.host.CombinedSource
import com.nerdflix.host.SourceConnection
import com.nerdflix.host.combinedRequest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*

private data class CopyTarget(val source: CombinedSource, val library: Long, val name: String)

/** Asks the owning server for a link to the file, then asks the other one to fetch it. Gives the origin to allow, if that is new. */
private suspend fun startCopy(from: SourceConnection, media: String, target: CopyTarget, trust: Boolean): String? {
    val ticket = Json.parseToJsonElement(from.combinedRequest("GET", "/api/media/$media/copy")).jsonObject
    val url = from.url(ticket.getValue("url").jsonPrimitive.content).toString()
    val answer = target.source.session.combinedRequest("POST", "/api/copies", buildJsonObject {
        put("url", url)
        put("name", ticket.getValue("name").jsonPrimitive.content)
        put("library", target.library)
        put("trust", trust)
    }.toString())
    return Json.parseToJsonElement(answer).jsonObject["trust"]?.jsonPrimitive?.contentOrNull
}

/** Saves the original file of a title from one library in another one that this TV's profile manages. */
@Composable
internal fun CombinedCopyDialog(title: String, media: String, source: CombinedSource, targets: List<CombinedSource>, onClose: () -> Unit) {
    var choices by remember { mutableStateOf<List<CopyTarget>?>(null) }
    var allow by remember { mutableStateOf<Pair<CopyTarget, String>?>(null) }
    var message by remember { mutableStateOf("Finding your libraries…") }
    var busy by remember { mutableStateOf(false) }
    var done by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    // Each step offers a new first button.
    val first = remember { FocusRequester() }
    LaunchedEffect(choices, allow, done) { withFrameNanos { }; runCatching { first.requestFocus() } }
    LaunchedEffect(Unit) {
        val found = targets.flatMap { target ->
            try {
                Json.parseToJsonElement(target.session.combinedRequest("GET", "/api/libraries")).jsonArray.map {
                    CopyTarget(target, it.jsonObject.getValue("id").jsonPrimitive.long, it.jsonObject.getValue("name").jsonPrimitive.content)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                emptyList()
            }
        }
        choices = found
        message = if (found.isEmpty()) "Add a library folder on your server first." else "Save it to:"
    }
    fun save(target: CopyTarget, trust: Boolean) {
        if (busy) return
        busy = true
        message = "Starting…"
        scope.launch {
            try {
                val origin = startCopy(source.session, media, target, trust)
                if (origin != null) {
                    allow = target to origin
                    message = "${target.source.label} has not copied from $origin before. Allow it only if you trust that server."
                } else {
                    done = true
                    message = "Copying to ${target.source.label}. Follow it in Nerdflix on a computer, under Video, Add-ons."
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: CombinedHttpError) {
                message = when (e.status) {
                    403 -> "This profile may not copy. The server's admin can allow it."
                    404 -> "This title cannot be copied. The server may need an update."
                    400 -> "This title is already in that library, or it cannot be saved there."
                    else -> "Couldn't start the copy. Try again."
                }
            } catch (_: Exception) {
                message = "Couldn't start the copy. Try again."
            } finally {
                busy = false
            }
        }
    }
    Dialog(onDismissRequest = onClose) {
        Surface {
            Column(Modifier.widthIn(max = 560.dp).padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Save a copy")
                Text("$title · ${source.label}")
                Text(message)
                val asked = allow
                if (!done && asked != null) Pill("Allow and save", modifier = Modifier.focusRequester(first)) { save(asked.first, true) }
                else if (!done) for ((index, target) in choices.orEmpty().take(8).withIndex()) {
                    Pill("${target.source.label} · ${target.name}", modifier = if (index == 0) Modifier.focusRequester(first) else Modifier) { save(target, false) }
                }
                Pill("Close", modifier = if (done || choices.isNullOrEmpty()) Modifier.focusRequester(first) else Modifier, onClick = onClose)
            }
        }
    }
}
