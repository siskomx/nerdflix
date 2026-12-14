package com.nerdflix.tv

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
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
internal fun ProfileSettings(
    owner: Api.PlaybackOwner,
    look: TvLook,
    onLook: (TvLook) -> Unit,
    onServer: () -> Unit,
    bookmarks: TvBookmarks,
    update: TvUpdate?,
    onHostSettings: (() -> Unit)?,
) {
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
            if (update != null) UpdateSettings(update)
            Pill("Change server", onClick = onServer)
            if (onHostSettings != null) Pill("Server on this device", onClick = onHostSettings)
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
        item { BookmarkEditor(bookmarks) }
        items(bookmarks.marks) { mark ->
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text(mark.t.ifBlank { mark.u })
                    if (mark.t.isNotBlank()) Text(mark.u, fontSize = 14.sp, maxLines = 2)
                }
                Button(
                    onClick = { scope.launch { bookmarks.replace(bookmarks.marks - mark) } },
                    enabled = bookmarks.editable && !bookmarks.busy,
                ) { Text("Remove") }
            }
        }
    }
}

@Composable
private fun BookmarkEditor(bookmarks: TvBookmarks) {
    val scope = rememberCoroutineScope()
    var title by remember(bookmarks) { mutableStateOf("") }
    var address by remember(bookmarks) { mutableStateOf("") }
    var validation by remember(bookmarks) { mutableStateOf("") }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Browser bookmarks", fontSize = 18.sp)
        if (bookmarks.editable) {
            BookmarkField("Title (optional)", title, KeyboardType.Text) { title = it.take(200) }
            BookmarkField("Web address", address, KeyboardType.Uri) {
                address = it.take(2_000)
                validation = ""
            }
            Button(
                onClick = {
                    val url = bookmarkAddress(address)
                    validation = when {
                        url == null -> "Enter a valid HTTP or HTTPS address."
                        bookmarks.marks.any { it.u == url } -> "This address is already bookmarked."
                        else -> ""
                    }
                    if (url != null && validation.isEmpty()) {
                        val mark = TvBookmark(title.trim().ifEmpty { Uri.parse(url).host.orEmpty().ifBlank { url } }.take(200), url)
                        scope.launch {
                            if (bookmarks.replace(bookmarks.marks + mark)) {
                                title = ""
                                address = ""
                            }
                        }
                    }
                },
                enabled = !bookmarks.busy,
            ) { Text("Add bookmark") }
            if (bookmarks.marks.isEmpty()) Text("No bookmarks yet.")
        } else if (!bookmarks.busy) {
            Button(onClick = { scope.launch { bookmarks.refresh() } }) { Text("Reload bookmarks") }
        }
        if (bookmarks.busy) Text("Working…")
        if (validation.isNotEmpty()) Text(validation)
        else if (bookmarks.message.isNotEmpty()) Text(bookmarks.message)
    }
}

@Composable
private fun BookmarkField(label: String, value: String, keyboard: KeyboardType, onChange: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(label)
        BasicTextField(
            value, onChange, Modifier.fillMaxWidth().background(Color(0xFF222222)).padding(12.dp),
            singleLine = true,
            textStyle = TextStyle(color = Color.White, fontSize = 16.sp),
            cursorBrush = SolidColor(Color.White),
            keyboardOptions = KeyboardOptions(keyboardType = keyboard),
        )
    }
}
