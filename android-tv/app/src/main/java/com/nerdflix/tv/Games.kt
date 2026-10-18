package com.nerdflix.tv

import android.annotation.SuppressLint
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.tv.material3.Button
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.Text

@OptIn(ExperimentalTvMaterial3Api::class)
@Composable
fun GamesTab(onOpen: (Int) -> Unit) = Load("games", { Api.games() }) { list ->
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 48.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (list.isEmpty()) item { Text("No games yet. Add a library with the Games category in the web app.", color = Color(0xFFAAAAAA)) }
        items(list, key = { it.id }) { g -> Button(onClick = { onOpen(g.id) }, modifier = Modifier.fillMaxWidth()) { Text("${g.title}  ·  ${g.system}${if (g.hasState) "  ·  saved" else ""}", fontSize = 18.sp, modifier = Modifier.fillMaxWidth()) } }
    }
}

/** The web app's emulator page (EmulatorJS, installed on the server) in a WebView; the device token is handed over through the page's localStorage. BACK leaves. */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun GameScreen(id: Int) {
    AndroidView(modifier = Modifier.fillMaxSize(), factory = { c ->
        WebView(c).apply {
            settings.javaScriptEnabled = true; settings.domStorageEnabled = true; settings.mediaPlaybackRequiresUserGesture = false
            var armed = false
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(v: WebView, url: String) {
                    if (armed) return
                    armed = true
                    v.evaluateJavascript("localStorage.setItem('hmp_token', '${Api.token}')") { v.loadUrl("${Api.base}/emu.html?id=$id") }
                }
            }
            loadUrl("${Api.base}/logo.svg") // any same-origin page, only to reach this origin's localStorage
            isFocusable = true; post { requestFocus() }
        }
    }, onRelease = { it.destroy() })
}
