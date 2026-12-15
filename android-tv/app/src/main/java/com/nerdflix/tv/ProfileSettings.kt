package com.nerdflix.tv

import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.ButtonDefaults
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Text
import com.nerdflix.host.HostEntry
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive

@Serializable internal data class TvLook(val theme: String = "default", val accent: String = "", val autoskip: Boolean = false)
@Serializable internal data class TvLanguages(val langs: List<String> = emptyList())
@Serializable internal data class TvBookmark(val t: String, val u: String)
@Serializable internal data class TvOpen(val url: String? = null)

private enum class SettingsPage(val label: String) {
    Appearance("Appearance"),
    Languages("Languages"),
    Playback("Playback"),
    Bookmarks("Browser bookmarks"),
    Servers("Servers & libraries"),
    About("About"),
}

private data class ProfileSettingsAccess(val viewer: Me?, val lookAvailable: Boolean, val languages: List<String>?)

private suspend fun <T> settingsValue(request: suspend () -> T): T? {
    return try {
        request()
    } catch (error: CancellationException) {
        throw error
    } catch (_: Exception) {
        null
    }
}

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
    var page by remember(owner) { mutableStateOf(SettingsPage.Appearance) }
    val sidebarFocus = remember(owner) { SettingsPage.entries.associateWith { FocusRequester() } }
    val panelFocus = remember(owner) { FocusRequester() }
    var enterPanel by remember(owner) { mutableStateOf(false) }
    var access by remember(owner) { mutableStateOf<ProfileSettingsAccess?>(null) }
    var attempt by remember(owner) { mutableIntStateOf(0) }
    var profileNote by remember(owner) { mutableStateOf("") }
    var busy by remember(owner) { mutableStateOf(false) }
    var avatar by remember(owner) { mutableStateOf<String?>(null) }
    var bookmarkedTitle by remember(owner) { mutableStateOf("") }
    var bookmarkedAddress by remember(owner) { mutableStateOf("") }
    var bookmarkValidation by remember(owner) { mutableStateOf("") }
    val languages = remember(owner) { TvLanguageSelection() }
    var originalLanguages by remember(owner) { mutableStateOf<List<String>?>(null) }
    val version = remember(context) {
        runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull()
    }

    LaunchedEffect(owner, attempt) {
        val result = coroutineScope {
            val viewer = async { settingsValue { Api.profileViewer(owner) } }
            val appearance = async { settingsValue { Api.profileLook(owner) } }
            val contentLanguages = async { settingsValue { Api.contentLanguages(owner).langs } }
            ProfileSettingsAccess(viewer.await(), appearance.await() != null, contentLanguages.await())
        }
        access = result
        result.languages?.let { saved ->
            if (originalLanguages == null || languages.codes == originalLanguages) languages.replace(saved)
            originalLanguages = saved
        }
        if (result.viewer?.profileKids == true && page == SettingsPage.Bookmarks) page = SettingsPage.Appearance
    }

    fun save(success: String, failure: String, request: suspend () -> Unit) {
        if (busy || access?.viewer?.profileKids != false) return
        busy = true
        profileNote = "Saving…"
        scope.launch {
            try {
                request()
                profileNote = success
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                profileNote = failure
            } finally {
                busy = false
            }
        }
    }

    fun updateLook(field: String, value: JsonPrimitive, success: String) {
        if (access?.lookAvailable != true) return
        save(success, "Couldn't save this preference. Try again.") { onLook(Api.saveLook(owner, field, value)) }
    }

    val viewer = access?.viewer
    val adult = viewer?.profileKids == false
    val kid = viewer?.profileKids == true
    val lookAvailable = access?.lookAvailable == true
    val bookmarkStatus = when {
        bookmarkValidation.isNotEmpty() -> bookmarkValidation
        bookmarks.busy -> "Working on bookmarks…"
        else -> bookmarks.message
    }
    val updateStatus = update?.note.orEmpty().ifEmpty { if (update?.busy == true) "Checking for updates…" else "" }
    val feedback = when (page) {
        SettingsPage.Bookmarks -> bookmarkStatus
        SettingsPage.About -> updateStatus
        else -> ""
    }.ifEmpty { profileNote }
    val panelShape = RoundedCornerShape(16.dp)

    LaunchedEffect(owner) {
        withFrameNanos { }
        sidebarFocus.getValue(page).requestFocus()
    }
    LaunchedEffect(enterPanel, page) {
        if (enterPanel) {
            withFrameNanos { }
            panelFocus.requestFocus(FocusDirection.Enter)
            enterPanel = false
        }
    }

    Column(
        Modifier.fillMaxSize().padding(horizontal = 40.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        TvSettingsTitle("Settings")
        Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(20.dp)) {
            LazyColumn(
                Modifier.width(198.dp).fillMaxHeight(),
                contentPadding = PaddingValues(5.dp),
                verticalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                SettingsPage.entries.filterNot { kid && it == SettingsPage.Bookmarks }.forEach { option ->
                    item(option.name) {
                        TvSettingsChoice(
                            option.label,
                            page == option,
                            Modifier.fillMaxWidth().focusRequester(sidebarFocus.getValue(option)).onPreviewKeyEvent { event ->
                                if (event.key != Key.DirectionRight) return@onPreviewKeyEvent false
                                if (event.type == KeyEventType.KeyDown && event.nativeKeyEvent.repeatCount == 0) {
                                    page = option
                                    enterPanel = true
                                }
                                true
                            },
                            alignStart = true,
                        ) {
                            page = option
                        }
                    }
                }
            }
            Column(
                Modifier.weight(1f).fillMaxHeight()
                    .background(TvInk.copy(alpha = 0.055f), panelShape)
                    .border(1.dp, TvInk.copy(alpha = 0.12f), panelShape)
                    .padding(horizontal = 16.dp, vertical = 12.dp)
                    .focusProperties {
                        onExit = {
                            if (requestedFocusDirection == FocusDirection.Left) sidebarFocus.getValue(page).requestFocus()
                        }
                    }
                    .focusRequester(panelFocus)
                    .focusGroup(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(page.label, Modifier.padding(horizontal = 6.dp), color = TvInk, fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
                key(page) {
                    when (page) {
                        SettingsPage.Languages -> {
                            when {
                                access == null -> TvSettingsDescription("Loading profile settings…")
                                viewer == null || originalLanguages == null -> SettingsRetry("Content languages are unavailable.") { attempt++ }
                                !adult -> {
                                    TvSettingsDescription(
                                        originalLanguages.orEmpty().joinToString(transform = ::tvLanguageName).ifBlank { "All languages" },
                                    )
                                    TvSettingsDescription("Language preferences are read-only for this profile.")
                                }
                                else -> {
                                    LanguageSettings(
                                        selection = languages,
                                        onToggle = { if (!busy) languages.toggle(it) },
                                        onClear = { if (!busy) languages.replace(emptyList()) },
                                        onSave = {
                                            if (!busy) {
                                                val chosen = languages.codes
                                                if (chosen == originalLanguages) {
                                                    profileNote = "Language preferences are up to date."
                                                } else {
                                                    save("Languages saved.", "Couldn't save languages. Try again.") {
                                                        val saved = Api.saveContentLanguages(owner, chosen).langs
                                                        originalLanguages = saved
                                                        languages.replace(saved)
                                                    }
                                                }
                                            }
                                        },
                                    )
                                }
                            }
                        }
                        else -> LazyColumn(
                            Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(horizontal = 6.dp, vertical = 6.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            when (page) {
                                SettingsPage.Appearance -> item {
                                    when {
                                        access == null -> TvSettingsDescription("Loading profile settings…")
                                        viewer == null || !lookAvailable -> SettingsRetry("Appearance settings are unavailable.") { attempt++ }
                                        adult -> AppearanceSettings(look, ::updateLook)
                                        else -> {
                                            val theme = when (look.theme) {
                                                "oled" -> "OLED"
                                                "light" -> "Light"
                                                else -> "Dark"
                                            }
                                            TvSettingsDescription("$theme theme")
                                            TvSettingsDescription("Appearance is read-only for this profile.")
                                        }
                                    }
                                    val avatarProfile = viewer?.takeIf { adult && it.kind == "admin" && it.profile > 0 }?.profile
                                    if (avatarProfile != null) {
                                        SettingsLabel("Profile avatar", Modifier.padding(top = 16.dp))
                                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            for ((id, name) in listOf("sol" to "Sun", "jaguar" to "Jaguar", "aguila" to "Eagle", "nopal" to "Cactus")) {
                                                TvSettingsChoice(name, avatar == id, Modifier.weight(1f)) {
                                                    save("Avatar saved.", "Couldn't save the avatar. Try again.") {
                                                        Api.saveAvatar(owner, avatarProfile, id)
                                                        avatar = id
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                                SettingsPage.Playback -> item {
                                    when {
                                        access == null -> TvSettingsDescription("Loading profile settings…")
                                        viewer == null || !lookAvailable -> SettingsRetry("Playback preferences are unavailable.") { attempt++ }
                                        adult -> Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                            TvSettingsDescription("Skip marked intros and credits automatically.")
                                            TvSettingsChoice(if (look.autoskip) "Auto-skip on" else "Auto-skip off", look.autoskip) {
                                                updateLook("autoskip", JsonPrimitive(!look.autoskip), "Playback preference saved.")
                                            }
                                        }
                                        else -> TvSettingsDescription(
                                            (if (look.autoskip) "Auto-skip is on." else "Auto-skip is off.") +
                                                " Playback preferences are read-only for this profile.",
                                        )
                                    }
                                }
                                SettingsPage.Bookmarks -> {
                                    item {
                                        BookmarkEditor(
                                            bookmarks, adult, bookmarkedTitle, bookmarkedAddress,
                                            onTitle = { bookmarkedTitle = it.take(200) },
                                            onAddress = {
                                                bookmarkedAddress = it.take(2_000)
                                                bookmarkValidation = ""
                                            },
                                            onAdd = {
                                                val link = bookmarkAddress(bookmarkedAddress)
                                                bookmarkValidation = when {
                                                    link == null -> "Enter a valid HTTP or HTTPS address."
                                                    bookmarks.marks.any { it.u == link } -> "This address is already bookmarked."
                                                    else -> ""
                                                }
                                                if (link != null && bookmarkValidation.isEmpty()) {
                                                    val title = bookmarkedTitle.trim().ifBlank { Uri.parse(link).host ?: link }.take(200)
                                                    scope.launch {
                                                        if (bookmarks.replace(bookmarks.marks + TvBookmark(title, link))) {
                                                            bookmarkedTitle = ""
                                                            bookmarkedAddress = ""
                                                        }
                                                    }
                                                }
                                            },
                                        )
                                    }
                                    itemsIndexed(bookmarks.marks, key = { index, mark -> "$index|${mark.u}" }) { _, mark ->
                                        Row(
                                            Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            Column(Modifier.weight(1f)) {
                                                Text(mark.t.ifBlank { mark.u }, color = TvInk, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                if (mark.t.isNotBlank()) TvSettingsDescription(mark.u, maxLines = 1)
                                            }
                                            if (adult && bookmarks.editable) {
                                                TvSettingsChoice("Remove") {
                                                    bookmarkValidation = ""
                                                    scope.launch { bookmarks.replace(bookmarks.marks - mark) }
                                                }
                                            }
                                        }
                                    }
                                }
                                SettingsPage.Servers -> item { ServerSettings(owner, onServer, onHostSettings) }
                                SettingsPage.About -> item {
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        TvSettingsDescription(listOfNotNull("Nerdflix TV", version).joinToString(" · "))
                                        if (update != null) {
                                            TvSettingsChoice("Check for updates") { update.check() }
                                            update.release?.let { release ->
                                                TvSettingsChoice("Update to ${release.label}") { update.install() }
                                            }
                                        }
                                    }
                                }
                                SettingsPage.Languages -> Unit
                            }
                        }
                    }
                }
            }
        }
        Box(Modifier.fillMaxWidth().heightIn(min = 24.dp).semantics { liveRegion = LiveRegionMode.Polite }) {
            if (feedback.isNotEmpty()) TvSettingsDescription(feedback)
        }
    }
}

@Composable
private fun AppearanceSettings(look: TvLook, onUpdate: (String, JsonPrimitive, String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        SettingsLabel("Theme")
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for ((theme, name) in listOf("default" to "Dark", "oled" to "OLED", "light" to "Light")) {
                TvSettingsChoice(name, look.theme == theme, Modifier.weight(1f)) {
                    onUpdate("theme", JsonPrimitive(theme), "Theme saved.")
                }
            }
        }
        SettingsLabel("Accent color")
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for ((color, name) in listOf("" to "Default", "#7c4dff" to "Violet", "#2f7df6" to "Blue", "#3bb54a" to "Green")) {
                val swatch = color.removePrefix("#").toLongOrNull(16)?.let { Color(0xff000000L or it) } ?: Color(0xFFD32F42)
                TvSettingsChoice(name, look.accent.equals(color, ignoreCase = true), Modifier.weight(1f), swatch = swatch) {
                    onUpdate("accent", JsonPrimitive(color), "Accent color saved.")
                }
            }
        }
    }
}

@Composable
private fun LanguageSettings(
    selection: TvLanguageSelection,
    onToggle: (String) -> Unit,
    onClear: () -> Unit,
    onSave: () -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    TvSettingsDescription(LanguageFilterDescription, Modifier.padding(horizontal = 6.dp))
    Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(selection.countLabel, Modifier.weight(1f), color = TvMuted, fontSize = 14.sp)
        TvSettingsChoice(if (expanded) "Common languages" else "More languages") { expanded = !expanded }
    }
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        TvLanguagePicker(selection, expanded, onToggle, Modifier.weight(1f))
        Row(Modifier.padding(horizontal = 6.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            TvSettingsChoice("Save languages", selected = true, onClick = onSave)
            TvSettingsChoice("Clear selection", onClick = onClear)
        }
    }
}

@Composable
private fun ServerSettings(owner: Api.PlaybackOwner, onServer: () -> Unit, onHostSettings: (() -> Unit)?) {
    val host by HostEntry.runningHost.collectAsState()
    val server = Api.selectedServer()
    val address = owner.connection?.origin ?: owner.origins.firstOrNull()
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        SettingsLabel(server?.let { "Current library · ${it.label}" } ?: "Current library")
        if (!address.isNullOrBlank()) TvSettingsDescription(address)
        TvSettingsChoice("Choose libraries", onClick = onServer)
        TvSettingsDescription("All libraries shows media from multiple paired servers.")
        if (onHostSettings != null) {
            SettingsLabel(if (host == null) "Hosting is stopped" else "Hosting is running")
            TvSettingsChoice(if (host == null) "Set up hosting" else "Manage hosting", onClick = onHostSettings)
            TvSettingsDescription("Mesh combines this TV’s hosted library with paired servers.")
        } else {
            TvSettingsDescription("This build runs as a client. Pair a server to browse its library.")
        }
    }
}

@Composable
private fun SettingsRetry(message: String, onRetry: () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        TvSettingsDescription(message)
        TvSettingsChoice("Try again", onClick = onRetry)
    }
}

@Composable
private fun BookmarkEditor(
    bookmarks: TvBookmarks,
    adult: Boolean,
    title: String,
    address: String,
    onTitle: (String) -> Unit,
    onAddress: (String) -> Unit,
    onAdd: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val keyboard = LocalSoftwareKeyboardController.current
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (adult && bookmarks.editable) {
            TvSettingsDescription(
                if (bookmarks.synchronized) "Bookmarks follow this profile across devices." else "Bookmarks are saved on this TV for this profile.",
            )
            if (bookmarks.marks.isEmpty()) TvSettingsDescription("No bookmarks yet.")
            BookmarkField("Title (optional)", title, KeyboardType.Text, onTitle)
            BookmarkField("Web address", address, KeyboardType.Uri, onAddress)
            TvSettingsChoice("Add bookmark") {
                if (!bookmarks.busy) {
                    keyboard?.hide()
                    onAdd()
                }
            }
        } else if (!bookmarks.busy) {
            TvSettingsChoice("Reload bookmarks") { scope.launch { bookmarks.refresh() } }
        }
    }
}

@Composable
private fun BookmarkField(label: String, value: String, keyboardType: KeyboardType, onChange: (String) -> Unit) {
    var focused by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(8.dp)
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        TvSettingsDescription(label)
        TvTextField(
            value, onChange,
            Modifier.fillMaxWidth()
                .onFocusChanged { focused = it.isFocused }
                .background(TvInk.copy(alpha = 0.06f), shape)
                .border(2.dp, if (focused) TvRing else TvInk.copy(alpha = 0.15f), shape)
                .padding(12.dp),
            singleLine = true,
            textStyle = TextStyle(color = TvInk, fontSize = 16.sp),
            cursorBrush = SolidColor(TvInk),
            keyboardOptions = KeyboardOptions(keyboardType = keyboardType, showKeyboardOnFocus = false),
        )
    }
}

@Composable
internal fun TvSettingsTitle(text: String) {
    Text(text, color = TvInk, fontSize = 30.sp, fontWeight = FontWeight.SemiBold)
}

@Composable
private fun SettingsLabel(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier, color = TvInk, fontSize = 17.sp, fontWeight = FontWeight.Medium)
}

@Composable
internal fun TvSettingsDescription(text: String, modifier: Modifier = Modifier, maxLines: Int = Int.MAX_VALUE) {
    Text(text, modifier, color = TvMuted, fontSize = 15.sp, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
}

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
internal fun TvSettingsChoice(
    label: String,
    selected: Boolean? = null,
    modifier: Modifier = Modifier,
    alignStart: Boolean = false,
    swatch: Color? = null,
    onClick: () -> Unit,
) {
    val foreground = TvInk
    val accent = MaterialTheme.colorScheme.primary
    val chosen = selected == true
    Button(
        onClick = onClick,
        modifier = if (selected == null) modifier else modifier.semantics { this.selected = chosen },
        colors = ButtonDefaults.colors(
            containerColor = if (chosen) accent.copy(alpha = 0.25f) else foreground.copy(alpha = 0.09f),
            contentColor = foreground,
            focusedContainerColor = if (chosen) accent.copy(alpha = 0.36f) else foreground.copy(alpha = 0.19f),
            focusedContentColor = foreground,
        ),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
    ) {
        if (swatch != null) Box(Modifier.padding(end = 6.dp).size(12.dp).background(swatch, CircleShape))
        if (alignStart && selected != null) {
            Box(Modifier.padding(end = 8.dp).size(4.dp, 16.dp).background(if (chosen) accent else Color.Transparent, CircleShape))
        }
        Text(
            label,
            modifier = if (alignStart) Modifier.fillMaxWidth() else Modifier,
            fontSize = 15.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
