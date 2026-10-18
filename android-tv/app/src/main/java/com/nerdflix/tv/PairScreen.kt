package com.nerdflix.tv

import androidx.compose.foundation.layout.Arrangement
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
import androidx.tv.material3.Button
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
fun PairScreen(onPaired: () -> Unit) {
    val ctx = LocalContext.current
    val focus = LocalFocusManager.current
    var address by remember { mutableStateOf(Api.base) }
    var pairing by remember { mutableStateOf<Pairing?>(null) }
    var error by remember { mutableStateOf("") }
    var attempt by remember { mutableIntStateOf(0) }
    var found by remember { mutableStateOf<List<String>>(emptyList()) }
    var searching by remember { mutableStateOf(true) }
    var search by remember { mutableIntStateOf(0) }
    // Look for the server on this network: on opening, and again on request. One hit fills the address in.
    LaunchedEffect(search) {
        searching = true; found = runCatching { findServers() }.getOrDefault(emptyList()); searching = false
        if (found.size == 1 && (address.isBlank() || address == Api.base)) address = found[0]
    }

    LaunchedEffect(attempt) {
        if (attempt == 0) return@LaunchedEffect
        error = ""; pairing = null
        try {
            Api.base = Api.normalise(address)
            val p = Api.startPairing(android.os.Build.MODEL ?: "Google TV")
            pairing = p
            while (true) {
                delay(2000)
                val r = Api.poll(p)
                if (r.status == "approved" && r.token != null) { Api.token = r.token; Api.remember(ctx); onPaired(); return@LaunchedEffect }
                if (r.status == "expired") { error = "Code expired. Try again."; pairing = null; return@LaunchedEffect }
            }
        } catch (e: Exception) { error = "Can't reach the server (${e.message}). Check the address."; pairing = null }
    }

    Column(Modifier.fillMaxSize().padding(64.dp), Arrangement.spacedBy(20.dp), Alignment.CenterHorizontally) {
        if (pairing == null) {
            Text("Nerdflix", fontSize = 36.sp)
            Text("Server address, e.g. 192.168.1.20:8080 or your tailnet name", color = Color(0xFFAAAAAA))
        }
        Box(Modifier.background(Color(0xFF222222)).padding(16.dp)) {
            BasicTextField(address, { address = it }, singleLine = true, modifier = Modifier.onPreviewKeyEvent { if (it.type == KeyEventType.KeyDown && it.key == Key.DirectionDown) { focus.moveFocus(FocusDirection.Down); true } else false }, textStyle = TextStyle(color = Color.White, fontSize = 24.sp),
                cursorBrush = SolidColor(Color.White), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go), keyboardActions = KeyboardActions(onGo = { if (address.isNotBlank()) attempt++ }))
        }
        val p = pairing
        if (p == null) {
            Text(if (searching) "Looking for your server on this network…" else if (found.isEmpty()) "No server found automatically. Type its address above." else if (found.size == 1) "Found ${found[0]}" else "Found ${found.size} servers, pick one:", color = Color(0xFFAAAAAA))
            if (found.size > 1) found.forEach { f -> Button(onClick = { address = f }) { Text(f) } }
            Button(onClick = { if (address.isNotBlank()) attempt++ }) { Text("Pair this TV") }
            if (!searching) Button(onClick = { search++ }) { Text("Find my server again") }
        }
        else {
            Text("Scan with your phone to approve, or enter the code under Settings, Devices", color = Color(0xFFAAAAAA))
            QrCode("${Api.base}/#/approve/${p.code}", 200.dp)
            Text(p.code.chunked(3).joinToString(" "), fontSize = 40.sp)
        }
        if (error.isNotEmpty()) Text(error, color = Color(0xFFFF8A80))
    }
}
