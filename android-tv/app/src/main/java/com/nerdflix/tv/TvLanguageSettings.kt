package com.nerdflix.tv

import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.tv.material3.Text
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

private const val MaxLanguages = 8
private val commonLanguages = listOf("en", "es", "fr", "de", "it", "pt", "ja", "ko", "zh", "ru", "ar", "hi")
private val allLanguages by lazy {
    Locale.getISOLanguages().map { Locale.forLanguageTag(it).toLanguageTag() }.distinct().sortedBy(::tvLanguageName)
}
internal const val LanguageFilterDescription =
    "The My languages filter shows content in your selected languages. Leave the list empty to show everything."

internal fun tvLanguageName(code: String): String =
    Locale.forLanguageTag(code).getDisplayLanguage(Locale.ENGLISH).takeUnless { it.equals(code, ignoreCase = true) }
        ?: code.uppercase(Locale.ROOT)

internal class TvLanguageSelection(initial: List<String> = emptyList()) {
    var codes by mutableStateOf(initial)
        private set
    var extraChoices by mutableStateOf(initial.filterNot { it in commonLanguages })
        private set

    val countLabel: String
        get() = if (codes.isEmpty()) "All languages" else "${codes.size} of $MaxLanguages selected"

    fun toggle(code: String) {
        if (code in codes) codes = codes - code
        else if (codes.size < MaxLanguages) replace(codes + code)
    }

    fun replace(saved: List<String>) {
        codes = saved
        extraChoices = (extraChoices + saved.filterNot { it in commonLanguages }).distinct()
    }
}

@Composable
internal fun TvLanguagePicker(
    selection: TvLanguageSelection,
    expanded: Boolean,
    onToggle: (String) -> Unit,
    modifier: Modifier = Modifier,
    firstFocus: FocusRequester? = null,
) {
    val choices = ((if (expanded) allLanguages else commonLanguages) + selection.extraChoices).distinct()
    BoxWithConstraints(modifier.fillMaxWidth()) {
        val columns = if (maxWidth >= 500.dp) 4 else 3
        key(expanded) {
            LazyColumn(
                contentPadding = PaddingValues(horizontal = 6.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                itemsIndexed(choices.chunked(columns)) { row, codes ->
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        for ((index, code) in codes.withIndex()) {
                            val focus = if (row == 0 && index == 0 && firstFocus != null) {
                                Modifier.focusRequester(firstFocus)
                            } else Modifier
                            TvSettingsChoice(tvLanguageName(code), code in selection.codes, focus.weight(1f)) { onToggle(code) }
                        }
                        repeat(columns - codes.size) { Box(Modifier.weight(1f)) }
                    }
                }
            }
        }
    }
}

internal class TvLanguagePrompt(
    private val owner: Api.PlaybackOwner,
    private val scope: CoroutineScope,
    private val complete: () -> Unit,
) {
    val selection = TvLanguageSelection()
    var note by mutableStateOf("")
        private set
    private var busy by mutableStateOf(false)

    fun toggle(code: String) {
        if (!busy) selection.toggle(code)
    }

    fun skip() {
        if (!busy) complete()
    }

    fun save() {
        if (busy || selection.codes.isEmpty()) return
        busy = true
        note = "Saving languages…"
        val chosen = selection.codes
        scope.launch {
            try {
                Api.saveContentLanguages(owner, chosen)
                complete()
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                note = "Couldn't save languages. Try again or show all languages."
            } finally {
                busy = false
            }
        }
    }
}

@Composable
internal fun rememberTvLanguagePrompt(owner: Api.PlaybackOwner, enabled: Boolean): TvLanguagePrompt? {
    val context = LocalContext.current
    val prefs = remember(context) { context.getSharedPreferences("tv_language_setup", Context.MODE_PRIVATE) }
    val scope = key(owner) { rememberCoroutineScope() }
    var checked by remember(owner) { mutableStateOf(false) }
    var prompt by remember(owner) { mutableStateOf<TvLanguagePrompt?>(null) }
    LaunchedEffect(owner, enabled) {
        if (!enabled || checked || owner.credential.isBlank()) return@LaunchedEffect
        try {
            val viewer = Api.profileViewer(owner)
            if (viewer.profileKids == false && viewer.profile > 0) {
                val sources = owner.connection?.owner?.let { listOf(it.serverId) } ?: owner.origins
                val keys = sources.map { source -> "$source|${viewer.profile}" }
                fun complete() {
                    prefs.edit().apply { keys.forEach { putBoolean(it, true) } }.apply()
                    prompt = null
                }
                if (keys.isNotEmpty()) {
                    if (keys.any { prefs.getBoolean(it, false) } || Api.contentLanguages(owner).langs.isNotEmpty()) {
                        complete()
                    } else {
                        prompt = TvLanguagePrompt(owner, scope, ::complete)
                    }
                }
            }
            checked = true
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            // A failed check leaves the prompt eligible the next time this profile is opened.
        }
    }
    return prompt.takeIf { enabled }
}

@Composable
internal fun TvLanguageOnboarding(prompt: TvLanguagePrompt) {
    val selection = prompt.selection
    val firstFocus = remember(prompt) { FocusRequester() }
    var showAllChoices by remember(prompt) { mutableStateOf(false) }
    LaunchedEffect(prompt) {
        withFrameNanos { }
        firstFocus.requestFocus()
    }
    BackHandler(onBack = prompt::skip)

    Box(Modifier.fillMaxSize().padding(horizontal = 32.dp, vertical = 24.dp), contentAlignment = Alignment.Center) {
        Column(
            Modifier.widthIn(max = 760.dp).fillMaxWidth().padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            TvSettingsTitle("Which languages do you watch?")
            TvSettingsDescription(LanguageFilterDescription)
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(selection.countLabel, Modifier.weight(1f), color = TvMuted)
                TvSettingsChoice(if (showAllChoices) "Common languages" else "More languages") {
                    showAllChoices = !showAllChoices
                }
            }
            TvLanguagePicker(
                selection, showAllChoices, prompt::toggle,
                modifier = Modifier.weight(1f, fill = false),
                firstFocus = firstFocus,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                if (selection.codes.isNotEmpty()) {
                    TvSettingsChoice("Save and continue", selected = true, onClick = prompt::save)
                }
                TvSettingsChoice("Show all languages", selected = selection.codes.isEmpty(), onClick = prompt::skip)
            }
            if (prompt.note.isNotEmpty()) TvSettingsDescription(prompt.note)
        }
    }
}
