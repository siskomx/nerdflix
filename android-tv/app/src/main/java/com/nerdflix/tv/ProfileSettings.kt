package com.nerdflix.tv

import android.content.Intent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.tv.material3.Text
import com.nerdflix.host.DeviceLibraryActivity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive

@Serializable internal data class TvLook(val theme: String = "default", val accent: String = "", val autoskip: Boolean = false)
@Serializable internal data class TvLanguages(val langs: List<String> = emptyList())
@Serializable internal data class TvBookmark(val t: String, val u: String)
@Serializable internal data class TvOpen(val url: String? = null)

@Composable
internal fun ProfileSettings(owner: Api.PlaybackOwner, look: TvLook, onLook: (TvLook) -> Unit, onServer: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var languages by remember { mutableStateOf("") }
    var supported by remember { mutableStateOf(false) }
    var avatarProfile by remember { mutableIntStateOf(0) }
    var message by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }

    LaunchedEffect(owner) {
        try {
            languages = Api.contentLanguages(owner).langs.joinToString(", ")
            supported = true
            val viewer = Api.profileViewer(owner)
            avatarProfile = viewer.profile.takeIf { viewer.kind == "admin" } ?: 0
        } catch (error: CancellationException) { throw error }
        catch (_: Exception) { message = "Profile settings are unavailable on this server." }
    }
    fun update(field: String, value: JsonPrimitive) {
        if (busy || !supported) return
        busy = true
        scope.launch {
            try { onLook(Api.saveLook(owner, field, value)); message = "Saved" }
            catch (error: CancellationException) { throw error }
            catch (error: Exception) { message = error.message ?: "Couldn't save profile settings." }
            finally { busy = false }
        }
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Text("Settings")
            Text("Version " + runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull().orEmpty())
            Pill("Change server", onClick = onServer)
            Pill("On this device") { context.startActivity(Intent(context, DeviceLibraryActivity::class.java)) }
        }
        if (avatarProfile > 0) item {
            Text("Profile avatar")
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf("sol" to "Sun", "jaguar" to "Jaguar", "aguila" to "Eagle", "nopal" to "Cactus").forEach { (id, label) ->
                    Pill(label) {
                        if (!busy) {
                            busy = true
                            scope.launch {
                                try { Api.saveAvatar(owner, avatarProfile, id); message = "Avatar saved" }
                                catch (error: CancellationException) { throw error }
                                catch (error: Exception) { message = error.message ?: "Couldn't save avatar." }
                                finally { busy = false }
                            }
                        }
                    }
                }
            }
        }
        if (supported) {
            item {
                Text("Appearance")
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("default", "oled", "light").forEach { theme ->
                        Pill(theme.replaceFirstChar { it.uppercase() }, look.theme == theme) { update("theme", JsonPrimitive(theme)) }
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("" to "Default", "#7c4dff" to "Violet", "#2f7df6" to "Blue", "#3bb54a" to "Green").forEach { (value, label) ->
                        Pill(label, look.accent == value) { update("accent", JsonPrimitive(value)) }
                    }
                }
                Pill("Auto-skip intros and credits", look.autoskip) { update("autoskip", JsonPrimitive(!look.autoskip)) }
            }
            item {
                Text("Content languages")
                BasicTextField(languages, { languages = it.take(48) }, singleLine = true, textStyle = TextStyle(color = Color.White))
                Pill("Save languages") {
                    if (!busy) {
                        busy = true
                        scope.launch {
                            try {
                                languages = Api.saveContentLanguages(owner, languages.lowercase().split(Regex("[,\\s]+")).filter(String::isNotBlank)).langs.joinToString(", ")
                                message = "Saved"
                            } catch (error: CancellationException) { throw error }
                            catch (error: Exception) { message = error.message ?: "Couldn't save profile settings." }
                            finally { busy = false }
                        }
                    }
                }
            }
        }
        item { if (message.isNotEmpty()) Text(message) }
    }
}
