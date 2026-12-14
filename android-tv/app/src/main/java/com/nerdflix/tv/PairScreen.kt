package com.nerdflix.tv

import androidx.compose.foundation.layout.*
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
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.input.key.*
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.delay

/** A QR code for [text]: dark modules on a white square (the quiet zone is part of the matrix). */
@Composable
fun QrCode(text: String, size: androidx.compose.ui.unit.Dp) {
    val m = remember(text) { QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0) }
    Canvas(Modifier.size(size).background(Color.White).padding(8.dp)) {
        val cell = this.size.width / m.width
        for (x in 0 until m.width) for (y in 0 until m.height) if (m[x, y]) drawRect(Color.Black, Offset(x * cell, y * cell), Size(cell + 0.5f, cell + 0.5f))
    }
}

/** Enter the server address, then approve the 6-digit code under Settings > Devices in the web app. */
@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun PairScreen(onPaired: () -> Unit, onHost: (() -> Unit)? = null) {
    val ctx = LocalContext.current
    val focus = LocalFocusManager.current
    var address by remember { mutableStateOf(Api.base) }
    var pairingOrigin by remember { mutableStateOf("") }
    var pairing by remember { mutableStateOf<Pairing?>(null) }
    var error by remember { mutableStateOf("") }
    var attempt by remember { mutableIntStateOf(0) }
    var found by remember { mutableStateOf<List<String>>(emptyList()) }
    var searching by remember { mutableStateOf(true) }
    var search by remember { mutableIntStateOf(0) }
    // Look for the server on this network: on opening, and again on request. One hit fills the address in.
    LaunchedEffect(search) {
        searching = true
        found = com.nerdflix.discovery.advertisedServers(ctx).ifEmpty { findServers() }
        searching = false
        if (found.size == 1 && (address.isBlank() || address == Api.base)) address = found[0]
    }

    LaunchedEffect(attempt) {
        if (attempt == 0) return@LaunchedEffect
        error = ""; pairing = null
        try {
            val origin = com.nerdflix.host.checkedOrigin(Api.normalise(address)) ?: error("Enter a server origin")
            pairingOrigin = origin
            val p = Api.startPairing(origin, android.os.Build.MODEL ?: "Google TV")
            pairing = p
            while (true) {
                delay(2000)
                val r = Api.poll(origin, p)
                if (r.status == "approved" && r.token != null) { Api.adoptPairing(origin, r.token); Api.remember(ctx); onPaired(); return@LaunchedEffect }
                if (r.status == "expired") { error = "Code expired. Try again."; pairing = null; return@LaunchedEffect }
            }
        } catch (e: Exception) { error = "Can't reach the server (${e.message}). Check the address."; pairing = null }
    }

    Row(Modifier.fillMaxSize().padding(64.dp), Arrangement.spacedBy(48.dp), Alignment.CenterVertically) {
        Column(Modifier.weight(1f), Arrangement.spacedBy(16.dp)) {
            Text("Nerdflix", fontSize = 36.sp)
            val p = pairing
            if (p == null) {
                if (onHost != null) Pill("Server on this device") { onHost.invoke() }
                Text("Choose a server or enter an address such as nerdflix.local:8080", color = Color(0xFFAAAAAA))
                Box(Modifier.background(Color(0xFF222222), RoundedCornerShape(8.dp)).padding(16.dp)) {
                    BasicTextField(address, { address = it }, singleLine = true, modifier = Modifier.onPreviewKeyEvent { if (it.type == KeyEventType.KeyDown && it.key == Key.DirectionDown) { focus.moveFocus(FocusDirection.Down); true } else false }, textStyle = TextStyle(color = Color.White, fontSize = 24.sp),
                        cursorBrush = SolidColor(Color.White), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go), keyboardActions = KeyboardActions(onGo = { if (address.isNotBlank()) attempt++ }))
                }
                Text(if (searching) "Looking for your computer on this network…" else if (found.isEmpty()) "No computer found automatically. Type its address above." else "Found ${found.size} computer${if (found.size == 1) "" else "s"}", color = Color(0xFFAAAAAA))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { found.forEach { f -> Pill(f, f == address) { address = f } } }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Pill("Pair this TV", true) { if (address.isNotBlank()) attempt++ }
                    if (!searching) Pill("Find again") { search++ }
                }
            } else {
                Text("Scan with your phone to approve, or enter this code under Settings, Devices in the web app", color = Color(0xFFAAAAAA))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { for (c in p.code) Text("$c", fontSize = 40.sp, modifier = Modifier.background(Color(0xFF222222), RoundedCornerShape(8.dp)).padding(horizontal = 14.dp, vertical = 8.dp)) }
            }
            if (error.isNotEmpty()) Text(error, color = Color(0xFFFF8A80))
        }
        val p = pairing
        if (p != null) QrCode("$pairingOrigin/#/approve/${p.code}", 240.dp)
        else Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for (row in listOf("123", "456", "789", ".0:")) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { for (k in row) Button({ address += k }, Modifier.size(64.dp), shape = CircleShape, contentPadding = PaddingValues(0.dp)) { Text("$k", fontSize = 24.sp) } }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { Pill("⌫ Delete") { address = address.dropLast(1) }; Pill("Clear") { address = "" } }
        }
    }
}
