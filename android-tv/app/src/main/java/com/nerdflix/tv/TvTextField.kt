package com.nerdflix.tv

import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.TextStyle

/** A text box a remote can walk past: resting on it opens nothing, OK starts typing, and the D-pad moves on to the next control. */
@Composable
fun TvTextField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    textStyle: TextStyle = TextStyle.Default,
    cursorBrush: SolidColor = SolidColor(androidx.compose.ui.graphics.Color.White),
    singleLine: Boolean = true,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    keyboardActions: KeyboardActions = KeyboardActions.Default,
    decorationBox: @Composable (inner: @Composable () -> Unit) -> Unit = { it() },
) {
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    var editing by remember { mutableStateOf(false) }
    LaunchedEffect(editing) { if (editing) { withFrameNanos { }; keyboard?.show() } }
    BasicTextField(
        value, onValueChange,
        modifier.onFocusChanged { if (!it.isFocused) editing = false }.onPreviewKeyEvent { e ->
            val down = e.type == KeyEventType.KeyDown
            when (e.key) {
                Key.DirectionCenter, Key.Enter -> if (editing) false else { if (!down) editing = true; true }
                Key.DirectionUp -> { if (down) focus.moveFocus(FocusDirection.Up); true }
                Key.DirectionDown -> { if (down) focus.moveFocus(FocusDirection.Down); true }
                Key.DirectionLeft -> if (editing) false else { if (down) focus.moveFocus(FocusDirection.Left); true }
                Key.DirectionRight -> if (editing) false else { if (down) focus.moveFocus(FocusDirection.Right); true }
                else -> false
            }
        },
        readOnly = !editing,
        textStyle = textStyle,
        cursorBrush = cursorBrush,
        singleLine = singleLine,
        keyboardOptions = keyboardOptions,
        keyboardActions = keyboardActions,
        decorationBox = decorationBox,
    )
}
