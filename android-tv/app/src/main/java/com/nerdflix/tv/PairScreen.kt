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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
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

/** Enter the server address, then approve the 6-digit code under Settings > Servers in the web app. A known [server] is asked for its code at once. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun PairScreen(onPaired: () -> Unit, onDevice: () -> Unit, onHost: (() -> Unit)? = null, server: String? = null, onCancel: () -> Unit = {}) {
    val ctx = LocalContext.current
    val focus = LocalFocusManager.current
    val connectFocus = remember { FocusRequester() }
    val serverFocus = remember { FocusRequester() }
    val manualFocus = remember { FocusRequester() }
    val addressFocus = remember { FocusRequester() }
    var connecting by remember { mutableStateOf(server != null) }
    var manual by remember { mutableStateOf(false) }
    val cancelFocus = remember { FocusRequester() }
    val pairFocus = remember { FocusRequester() }
    val scheme = MaterialTheme.colorScheme
    var address by remember { mutableStateOf(Api.base) }
    var addressFocused by remember { mutableStateOf(false) }
    var pairingOrigin by remember { mutableStateOf(server) }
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
    fun beginPairing(input: String = address) {
        if (pairingOrigin != null) return
        val origin = input.takeIf { it.isNotBlank() }?.let { checkedOrigin(Api.normalise(it)) }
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
    BackHandler(enabled = connecting) {
        when {
            pending -> if (server != null) onCancel() else cancelPairing()
            manual -> { manual = false; error = "" }
            else -> { connecting = false; error = ""; attempted = false }
        }
    }
    LaunchedEffect(connecting, pending, manual) {
        withFrameNanos { }
        when {
            pending -> cancelFocus.requestFocus()
            !connecting -> connectFocus.requestFocus()
            manual && attempted -> pairFocus.requestFocus()
            manual -> addressFocus.requestFocus()
            found.isNotEmpty() && runCatching { serverFocus.requestFocus() }.getOrDefault(false) -> Unit
            else -> manualFocus.requestFocus()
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
            NerdflixBrand()
            val p = pairing
            if (!connecting) {
                Text("How would you like to get started?", fontSize = 23.sp)
                Pill("Connect to a server", modifier = Modifier.focusRequester(connectFocus)) { connecting = true }
                Text("Watch from a Nerdflix server on your network.", color = TvMuted, fontSize = 18.sp)
                Pill("Open device library", onClick = onDevice)
                Text("Browse media on this TV or a connected USB drive.", color = TvMuted, fontSize = 18.sp)
                if (onHost != null) {
                    Pill("Share media from this TV", onClick = onHost)
                    Text("Set up a server for other devices on your network.", color = TvMuted, fontSize = 18.sp)
                }
            } else if (!pending && manual) {
                Text("Enter the server address, such as nerdflix.local:8080.", color = TvMuted, fontSize = 18.sp)
                TvTextField(
                    address, { address = it }, singleLine = true,
                    modifier = Modifier.fillMaxWidth().focusRequester(addressFocus).onFocusChanged { addressFocused = it.isFocused }
                        .semantics { contentDescription = "Server address" }
                        .border(2.dp, if (addressFocused) TvRing else Color.Transparent, RoundedCornerShape(8.dp))
                        .padding(2.dp).background(scheme.surfaceVariant, RoundedCornerShape(8.dp)).padding(12.dp),
                    textStyle = TextStyle(color = scheme.onSurfaceVariant, fontSize = 20.sp),
                    cursorBrush = SolidColor(scheme.onSurfaceVariant),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                    keyboardActions = KeyboardActions(onGo = { beginPairing() }),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Pill("Pair this TV", modifier = Modifier.focusRequester(pairFocus)) { beginPairing() }
                    Pill("Back to servers") { manual = false; error = "" }
                }
            } else if (!pending) {
                Text("Connect to a server", fontSize = 23.sp)
                val status = when {
                    searching -> "Looking for servers on this network…"
                    found.isEmpty() -> "No servers found. Check that both devices are on the same network, or enter the address."
                    else -> "Choose a server to request a pairing code."
                }
                Text(status, color = TvMuted, fontSize = 18.sp)
                if (found.isNotEmpty()) LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    items(found, key = { it }) { server ->
                        val target = if (server == found.first()) Modifier.focusRequester(serverFocus) else Modifier
                        Pill(server, modifier = target) { beginPairing(server) }
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Pill("Enter address", modifier = Modifier.focusRequester(manualFocus)) { manual = true; error = ""; attempted = false }
                    if (!searching) Pill("Find again") { search++ }
                    Pill("Back") { connecting = false; error = "" }
                }
            } else if (p == null) {
                Text("Requesting a pairing code…", color = TvMuted)
            } else {
                Text("Scan with your phone to approve, or enter this code under Settings → Servers & devices → Pair a device in the web app.", color = TvMuted)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (digit in p.code) Text(
                        "$digit", fontSize = 34.sp, color = scheme.onSurfaceVariant,
                        modifier = Modifier.background(scheme.surfaceVariant, RoundedCornerShape(8.dp))
                            .padding(horizontal = 12.dp, vertical = 6.dp),
                    )
                }
            }
            if (pending) Pill("Cancel pairing", modifier = Modifier.focusRequester(cancelFocus), onClick = { if (server != null) onCancel() else cancelPairing() })
            if (error.isNotEmpty()) Text(error, color = scheme.error)
        }
        val p = pairing
        val origin = pairingOrigin
        if (p != null && origin != null) {
            QrCode("$origin/#/approve/${p.code}", 210.dp)
        } else if (manual && !pending) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                for (row in listOf("123", "456", "789", ".0:")) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        for (key in row) {
                            Button(
                                onClick = { address += key },
                                modifier = Modifier.size(54.dp),
                                shape = CircleShape,
                                contentPadding = PaddingValues(0.dp),
                            ) { Text("$key", fontSize = 22.sp) }
                        }
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Pill("Delete") { address = address.dropLast(1) }
                    Pill("Clear") { address = "" }
                }
            }
        }
    }
}
