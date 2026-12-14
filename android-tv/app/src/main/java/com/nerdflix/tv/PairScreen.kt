package com.nerdflix.tv

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.*
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Text
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.delay
import kotlinx.coroutines.CancellationException
import com.nerdflix.host.checkedOrigin

/** A QR code for [text]: dark modules on a white square (the quiet zone is part of the matrix). */
@Composable
fun QrCode(text: String, size: androidx.compose.ui.unit.Dp) {
    val m = remember(text) { QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0) }
    Canvas(Modifier.size(size).background(Color.White).padding(8.dp)) {
        val cell = this.size.width / m.width
        for (x in 0 until m.width) for (y in 0 until m.height) if (m[x, y]) drawRect(Color.Black, Offset(x * cell, y * cell), Size(cell + 0.5f, cell + 0.5f))
    }
}

/** Enter the server address, then approve the 6-digit code under Settings > Servers in the web app. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun PairScreen(onPaired: () -> Unit, onDevice: () -> Unit, onHost: (() -> Unit)? = null) {
    val ctx = LocalContext.current
    val focus = LocalFocusManager.current
    val deviceFocus = remember { FocusRequester() }
    val cancelFocus = remember { FocusRequester() }
    val pairFocus = remember { FocusRequester() }
    val scheme = MaterialTheme.colorScheme
    var address by remember { mutableStateOf(Api.base) }
    var addressFocused by remember { mutableStateOf(false) }
    var pairingOrigin by remember { mutableStateOf<String?>(null) }
    var pairing by remember { mutableStateOf<Pairing?>(null) }
    var error by remember { mutableStateOf("") }
    var attempted by remember { mutableStateOf(false) }
    var found by remember { mutableStateOf<List<String>>(emptyList()) }
    var searching by remember { mutableStateOf(true) }
    var search by remember { mutableIntStateOf(0) }
    fun cancelPairing() {
        pairingOrigin = null
        pairing = null
    }
    fun beginPairing() {
        if (pairingOrigin != null) return
        val origin = address.takeIf { it.isNotBlank() }?.let { checkedOrigin(Api.normalise(it)) }
        if (origin == null) {
            error = "Enter a server address such as nerdflix.local:8080."
            return
        }
        focus.clearFocus(force = true)
        error = ""
        attempted = true
        pairingOrigin = origin
    }
    val pending = pairingOrigin != null
    BackHandler(enabled = pending) { cancelPairing() }
    LaunchedEffect(pending) {
        withFrameNanos { }
        when {
            pending -> cancelFocus.requestFocus()
            attempted -> pairFocus.requestFocus()
            else -> deviceFocus.requestFocus()
        }
    }
    LaunchedEffect(search) {
        searching = true
        found = try {
            com.nerdflix.discovery.advertisedServers(ctx).ifEmpty { findServers() }.distinct()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            emptyList()
        }
        searching = false
        if (pairingOrigin == null && found.size == 1 && address.isBlank()) address = found.first()
    }

    LaunchedEffect(pairingOrigin) {
        val origin = pairingOrigin ?: return@LaunchedEffect
        try {
            val p = Api.startPairing(origin, android.os.Build.MODEL ?: "Google TV")
            if (pairingOrigin != origin) return@LaunchedEffect
            pairing = p
            while (true) {
                delay(2000)
                val r = Api.poll(origin, p)
                if (pairingOrigin != origin) return@LaunchedEffect
                if (r.status == "approved" && r.token != null) {
                    Api.adoptPairing(origin, r.token)
                    Api.remember(ctx)
                    onPaired()
                    return@LaunchedEffect
                }
                if (r.status == "expired" || r.status == "denied") {
                    error = if (r.status == "expired") "The code expired. Pair this TV to get a new code." else "Pairing was declined. You can try again."
                    cancelPairing()
                    return@LaunchedEffect
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (pairingOrigin == origin) {
                error = loadFailureMessage(e)
                cancelPairing()
            }
        }
    }

    Row(Modifier.fillMaxSize().padding(horizontal = 48.dp, vertical = 32.dp), Arrangement.spacedBy(32.dp), Alignment.CenterVertically) {
        Column(Modifier.weight(1f), Arrangement.spacedBy(12.dp)) {
            Text("Nerdflix", fontSize = 36.sp)
            val p = pairing
            if (!pending) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Pill("Device library", modifier = Modifier.focusRequester(deviceFocus), onClick = onDevice)
                    if (onHost != null) Pill("Host this device", onClick = onHost)
                }
                Text("Choose a server or enter an address such as nerdflix.local:8080", color = TvMuted)
                BasicTextField(
                    address, { address = it }, singleLine = true,
                    modifier = Modifier.fillMaxWidth().onFocusChanged { addressFocused = it.isFocused }
                        .semantics { contentDescription = "Server address" }
                        .onPreviewKeyEvent {
                            it.type == KeyEventType.KeyDown && it.key == Key.DirectionDown && focus.moveFocus(FocusDirection.Down)
                        }
                        .border(2.dp, if (addressFocused) TvRing else Color.Transparent, RoundedCornerShape(8.dp))
                        .padding(2.dp).background(scheme.surfaceVariant, RoundedCornerShape(8.dp)).padding(12.dp),
                    textStyle = TextStyle(color = scheme.onSurfaceVariant, fontSize = 20.sp),
                    cursorBrush = SolidColor(scheme.onSurfaceVariant),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                    keyboardActions = KeyboardActions(onGo = { beginPairing() }),
                )
                val status = when {
                    searching -> "Looking for servers on this network…"
                    found.isEmpty() -> "No servers found on this network."
                    else -> "Servers found on this network"
                }
                Text(status, color = TvMuted)
                if (found.isNotEmpty()) LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    items(found, key = { it }) { server -> Pill(server, server == address) { address = server } }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Pill("Pair this TV", true, Modifier.focusRequester(pairFocus), ::beginPairing)
                    if (!searching) Pill("Find again") { search++ }
                }
            } else if (p == null) {
                Text("Requesting a pairing code…", color = TvMuted)
            } else {
                Text("Scan with your phone to approve, or enter this code under Settings → Servers in the web app.", color = TvMuted)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (digit in p.code) Text(
                        "$digit", fontSize = 34.sp, color = scheme.onSurfaceVariant,
                        modifier = Modifier.background(scheme.surfaceVariant, RoundedCornerShape(8.dp))
                            .padding(horizontal = 12.dp, vertical = 6.dp),
                    )
                }
            }
            if (pending) Pill("Cancel pairing", modifier = Modifier.focusRequester(cancelFocus), onClick = ::cancelPairing)
            if (error.isNotEmpty()) Text(error, color = scheme.error)
        }
        val p = pairing
        val origin = pairingOrigin
        if (p != null && origin != null) QrCode("$origin/#/approve/${p.code}", 210.dp)
        else if (!pending) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for (row in listOf("123", "456", "789", ".0:")) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { for (k in row) Button({ address += k }, Modifier.size(64.dp), shape = CircleShape, contentPadding = PaddingValues(0.dp)) { Text("$k", fontSize = 24.sp) } }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { Pill("⌫ Delete") { address = address.dropLast(1) }; Pill("Clear") { address = "" } }
        }
    }
}
