package com.nerdflix.host

import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.content.res.ColorStateList
import android.widget.ImageView
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import android.os.Bundle
import android.app.AlertDialog
import android.view.View
import android.view.Gravity
import androidx.activity.result.contract.ActivityResultContracts
import org.json.JSONObject
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.text.InputType
import java.net.HttpURLConnection
import java.net.URL
import java.net.Inet4Address
import java.net.NetworkInterface
import org.json.JSONArray
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock

class ServerActivity : ComponentActivity() {
    private lateinit var libraryMessage: TextView
    private var lanCode: AlertDialog? = null
    private var lanCodeAddress: String? = null
    private var pendingDocument: String? = null
    private var indexingDocument = false
    private val documents = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val uri = result.data?.data ?: return@registerForActivityResult
        if (result.resultCode != RESULT_OK) return@registerForActivityResult
        try {
            contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (_: SecurityException) {
            libraryMessage.text = "This picker did not grant lasting read access."
            return@registerForActivityResult
        }
        pendingDocument = uri.toString()
        indexPendingDocument()
    }

    private fun indexPendingDocument() {
        val source = pendingDocument ?: return
        if (indexingDocument) return
        if (HostSession.state.value.address == null) {
            libraryMessage.text = "Start hosting to index the selected library."
            return
        }
        indexingDocument = true
        libraryMessage.text = "Scanning…"
        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                HostSession.mutex.withLock {
                    if (HostSession.state.value.address == null) return@withLock null
                    runCatching { JSONObject(NativeHost.scanDocuments(source, "Local documents")) }
                }
            }
            indexingDocument = false
            if (pendingDocument != source) {
                indexPendingDocument()
                return@launch
            }
            if (result == null) {
                libraryMessage.text = "Start hosting to index the selected library."
                return@launch
            }
            pendingDocument = null
            libraryMessage.text = result.getOrNull()?.let { value ->
                value.optString("error").ifBlank { "Indexed ${value.optInt("files")} media files" }
            } ?: "The selected source could not be read."
        }
    }

    private fun chooseDocuments() {
        val folder = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        val file = Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        fun launchFile() {
            try {
                documents.launch(file)
            } catch (_: ActivityNotFoundException) {
                libraryMessage.text = "No document picker is available. Only the private media folder can be used."
            }
        }
        AlertDialog.Builder(this).setTitle("Add read-only library")
            .setItems(arrayOf("Read-only folder", "Read-only media file")) { _, index ->
                if (index == 0) {
                    try {
                        documents.launch(folder)
                    } catch (_: ActivityNotFoundException) {
                        launchFile()
                    }
                } else {
                    launchFile()
                }
            }.show()
    }

    private fun refreshReadOnlyLibraries() = lifecycleScope.launch {
        libraryMessage.text = "Refreshing read-only libraries"
        libraryMessage.text = withContext(Dispatchers.IO) {
            runCatching {
                val result = HostSession.mutex.withLock { JSONObject(NativeHost.documentSources()) }
                val sources = result.getJSONArray("sources")
                var refreshed = 0
                var unavailable = 0
                for (index in 0 until sources.length()) {
                    val ok = HostSession.mutex.withLock {
                        if (HostSession.state.value.address == null) return@withContext "Hosting is stopped."
                        runCatching {
                            val scan = JSONObject(NativeHost.scanDocuments(sources.getString(index), "Local documents"))
                            check(!scan.has("error"))
                        }.isSuccess
                    }
                    if (ok) refreshed++ else unavailable++
                }
                val keys = HostSession.mutex.withLock { HostVault.webDavLibraries(this@ServerActivity).map { it.key } }
                for (key in keys) {
                    val ok = HostSession.mutex.withLock {
                        if (HostSession.state.value.address == null) return@withContext "Hosting is stopped."
                        runCatching {
                            HostVault.webDavLibraries(this@ServerActivity).first { it.key == key }.scan()
                        }.isSuccess
                    }
                    if (ok) refreshed++ else unavailable++
                }
                when {
                    unavailable > 0 -> "Refreshed $refreshed. Unavailable: $unavailable. Their titles and history are still saved."
                    refreshed > 0 -> "Refreshed $refreshed read-only libraries."
                    else -> "No saved read-only libraries."
                }
            }.getOrDefault("Saved read-only libraries could not be refreshed.")
        }
    }

    private fun chooseWebDav() {
        val address = EditText(this).apply { hint = "https://192.168.1.20/media/" }
        val user = EditText(this).apply { hint = "Username (optional)" }
        val password = EditText(this).apply {
            hint = "Password"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        val inputs = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(TextView(this@ServerActivity).apply {
                text = "Use your NAS's private IPv4 address. HTTPS protects credentials in transit."
            })
            addView(address)
            addView(user)
            addView(password)
        }
        AlertDialog.Builder(this).setTitle("Add read-only WebDAV").setView(inputs)
            .setNegativeButton("Cancel", null).setPositiveButton("Add") { _, _ ->
                val library = WebDavLibrary(address.text.toString().trim(), user.text.toString(), password.text.toString())
                password.text.clear()
                lifecycleScope.launch {
                    libraryMessage.text = "Indexing WebDAV"
                    libraryMessage.text = withContext(Dispatchers.IO) {
                        HostSession.mutex.withLock {
                            val count = runCatching { library.scan() }.getOrElse {
                                return@withLock "Check the private WebDAV address, credentials and media folder."
                            }
                            runCatching { HostVault.saveWebDav(this@ServerActivity, library) }.fold(
                                onSuccess = { "Indexed $count WebDAV media files." },
                                onFailure = { "Indexed $count files. WebDAV settings could not be saved for restart." },
                            )
                        }
                    }
                }
            }.show()
    }

    private fun share(address: String, port: Int, name: String) {
        lifecycleScope.launch {
            withContext(Dispatchers.IO) {
                HostSession.mutex.withLock {
                    val result = runCatching { HostSession.parse(NativeHost.setLan(address, port, name)) }
                        .getOrElse { HostSession.state.value.copy(error = "LAN sharing failed") }
                        .let { next ->
                            if (next.address == null) HostSession.state.value.copy(error = next.error)
                            else next
                        }
                    HostSession.publish(result)
                }
            }
        }
    }

    private fun chooseLan() {
        val addresses = runCatching {
            NetworkInterface.getNetworkInterfaces().toList().filter { it.isUp && !it.isLoopback }
                .flatMap { it.inetAddresses.toList() }.filterIsInstance<Inet4Address>()
                .filter { it.isSiteLocalAddress }.mapNotNull { it.hostAddress }.distinct()
        }.getOrDefault(emptyList())
        if (addresses.isEmpty()) {
            libraryMessage.text = "Connect to your home Wi-Fi or Ethernet, then try sharing again."
            return
        }
        fun confirmSharing(address: String) {
            val prefs = getSharedPreferences("host_display", MODE_PRIVATE)
            val name = EditText(this).apply {
                setText(prefs.getString("name", "nerdflix"))
                hint = "Name on your network"
            }
            val port = EditText(this).apply {
                hint = "Port (automatic)"
                inputType = InputType.TYPE_CLASS_NUMBER
                visibility = View.GONE
            }
            val advanced = Button(this).apply {
                text = "Advanced network settings"
                setOnClickListener {
                    port.visibility = View.VISIBLE
                    visibility = View.GONE
                    port.requestFocus()
                }
            }
            val inputs = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                addView(name)
                addView(advanced)
                addView(port)
            }
            val dialog = AlertDialog.Builder(this).setTitle("Allow other devices to connect?")
                .setMessage("Use only a trusted network. Traffic to $address is unencrypted. You approve each new device.")
                .setView(inputs).setNegativeButton("Cancel", null).setPositiveButton("Allow", null).show()
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val label = name.text.toString().trim()
                val selectedPort = port.text.toString().ifBlank { "0" }.toIntOrNull()
                when {
                    !label.matches(Regex("[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?")) -> {
                        name.requestFocus()
                        name.error = "Use 1 to 63 letters or numbers with hyphens only between them."
                    }
                    selectedPort == null || selectedPort !in 0..65535 -> {
                        port.requestFocus()
                        port.error = "Enter a port from 1 to 65535 or leave blank."
                    }
                    else -> {
                        prefs.edit().putString("name", label).apply()
                        dialog.dismiss()
                        share(address, selectedPort, label)
                    }
                }
            }
        }
        if (addresses.size == 1) confirmSharing(addresses.single())
        else AlertDialog.Builder(this).setTitle("Choose your home network address")
            .setItems(addresses.toTypedArray()) { _, index -> confirmSharing(addresses[index]) }
            .setNegativeButton("Cancel", null).show()
    }

    private suspend fun admin(method: String, route: String, body: JSONObject? = null, readTimeout: Int = 5000): String = withContext(Dispatchers.IO) {
        val address = HostSession.state.value.address ?: error("Host stopped")
        val secret = HostSession.credentials?.first ?: error("No local administrator session")
        val request = URL("http://$address/api/$route").openConnection(java.net.Proxy.NO_PROXY) as HttpURLConnection
        try {
            request.instanceFollowRedirects = false
            request.connectTimeout = 3000
            request.readTimeout = readTimeout
            request.requestMethod = method
            request.setRequestProperty("Authorization", "Bearer $secret")
            if (body != null) {
                request.doOutput = true
                request.setRequestProperty("Content-Type", "application/json")
                request.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            check(request.responseCode in 200..299)
            request.inputStream.bufferedReader().use { it.readText() }
        } finally { request.disconnect() }
    }

    private fun chooseTuner() {
        val address = EditText(this).apply { hint = "http://192.168.1.20" }
        val guide = EditText(this).apply { hint = "XMLTV guide URL" }
        val fields = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(TextView(this@ServerActivity).apply { text = "Keep Nerdflix visible during scheduled recordings." })
            addView(address)
            addView(guide)
        }
        AlertDialog.Builder(this).setTitle("Add HDHomeRun tuner").setView(fields)
            .setNegativeButton("Cancel", null).setPositiveButton("Import channels") { _, _ ->
                val tuner = address.text.toString().trim()
                val guideUrl = guide.text.toString().trim()
                lifecycleScope.launch {
                    libraryMessage.text = "Importing tuner channels…"
                    libraryMessage.text = runCatching {
                        val source = JSONObject(admin("POST", "live/sources", JSONObject().put("type", "hdhomerun")
                            .put("name", "HDHomeRun").put("url", tuner).put("epgUrl", guideUrl)))
                        val sourceId = source.getInt("id")
                        try {
                            val lineup = JSONObject(admin("POST", "live/sources/$sourceId/refresh", readTimeout = 20_000))
                            "Imported ${lineup.optInt("channels")} tuner channels."
                        } catch (e: Exception) {
                            if (e is kotlinx.coroutines.CancellationException) throw e
                            runCatching { admin("DELETE", "live/sources/$sourceId") }
                            "Check the tuner and guide addresses."
                        }
                    }.getOrElse {
                        if (it is kotlinx.coroutines.CancellationException) throw it
                        "Check the tuner and guide addresses."
                    }
                }
            }.show()
    }

    private fun showLanCode() {
        val address = HostSession.state.value.lan ?: return
        val pairingAddress = "http://$address/#/pair"
        val size = (256 * resources.displayMetrics.density).toInt()
        val matrix = QRCodeWriter().encode(pairingAddress, BarcodeFormat.QR_CODE, size, size)
        val pixels = IntArray(matrix.width * matrix.height) { position ->
            if (matrix[position % matrix.width, position / matrix.width]) Color.BLACK else Color.WHITE
        }
        val code = Bitmap.createBitmap(pixels, matrix.width, matrix.height, Bitmap.Config.ARGB_8888)
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 8, 24, 8)
            addView(ImageView(this@ServerActivity).apply {
                setImageBitmap(code)
                contentDescription = "QR code for the Nerdflix LAN pairing page"
                scaleType = ImageView.ScaleType.FIT_CENTER
            }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, size))
            addView(TextView(this@ServerActivity).apply {
                text = "Scan on the device you want to pair, or open $pairingAddress. Then approve its six-digit code here."
            })
        }
        lanCode?.dismiss()
        lanCodeAddress = address
        lanCode = AlertDialog.Builder(this).setTitle("Pair a device").setView(content)
            .setNegativeButton("Close", null)
            .setPositiveButton("Approve a code") { _, _ -> if (HostSession.state.value.lan == address) pair() }
            .show()
    }

    private fun pair() = lifecycleScope.launch {
        val profiles = runCatching { JSONArray(admin("GET", "profiles")) }.getOrNull()
        if (profiles == null || profiles.length() == 0) {
            libraryMessage.text = "No profiles are available."
            return@launch
        }
        val names = Array(profiles.length()) { profiles.getJSONObject(it).getString("name") }
        AlertDialog.Builder(this@ServerActivity).setTitle("Choose the profile to pair")
            .setItems(names) { _, index ->
                val input = EditText(this@ServerActivity).apply {
                    hint = "Six-digit code shown on the other device"; inputType = InputType.TYPE_CLASS_NUMBER
                }
                val dialog = AlertDialog.Builder(this@ServerActivity).setTitle("Pair a device")
                    .setMessage("Enter a code from a device you trust. It will use the profile " + names[index] + ".")
                    .setView(input).setNegativeButton("Cancel", null).setPositiveButton("Approve", null).show()
                val approve = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
                approve.setOnClickListener {
                    val code = input.text.toString().trim()
                    if (!code.matches(Regex("[0-9]{6}"))) {
                        input.requestFocus()
                        input.error = "Enter all six digits from the other device."
                        return@setOnClickListener
                    }
                    approve.isEnabled = false
                    input.isEnabled = false
                    dialog.setCancelable(false)
                    dialog.getButton(AlertDialog.BUTTON_NEGATIVE).isEnabled = false
                    lifecycleScope.launch submit@{
                        val accepted = runCatching { admin("POST", "pair/approve", JSONObject()
                            .put("code", code).put("profileId", profiles.getJSONObject(index).getLong("id"))) }.isSuccess
                        if (!dialog.isShowing) return@submit
                        if (accepted) {
                            dialog.dismiss()
                            android.widget.Toast.makeText(this@ServerActivity, "Device paired", android.widget.Toast.LENGTH_SHORT).show()
                        } else {
                            dialog.setCancelable(true)
                            dialog.getButton(AlertDialog.BUTTON_NEGATIVE).isEnabled = true
                            approve.isEnabled = true
                            input.isEnabled = true
                            input.requestFocus()
                            input.selectAll()
                            input.error = "Could not pair. Check sharing and request a new code."
                        }
                    }
                }
            }.show()
    }

    private fun devices() = lifecycleScope.launch {
        val devices = runCatching { JSONArray(admin("GET", "devices")) }.getOrNull() ?: run {
            libraryMessage.text = "Could not load devices. Check that the server is running and try again."
            return@launch
        }
        val rows = (0 until devices.length()).map(devices::getJSONObject).filter { it.optString("name") != "This device" }
        if (rows.isEmpty()) {
            AlertDialog.Builder(this@ServerActivity).setTitle("No paired devices yet")
                .setMessage("Allow other devices to connect, then choose Pair a device.")
                .setPositiveButton("OK", null).show()
            return@launch
        }
        AlertDialog.Builder(this@ServerActivity).setTitle("Paired devices")
            .setItems(rows.map { it.optString("name") }.toTypedArray()) { _, index ->
                AlertDialog.Builder(this@ServerActivity).setTitle("Revoke this device?")
                    .setNegativeButton("Cancel", null).setPositiveButton("Revoke") { _, _ ->
                        lifecycleScope.launch {
                            libraryMessage.text = if (runCatching { admin("DELETE", "devices/${rows[index].getLong("id")}") }.isSuccess)
                                "Device revoked." else "The device could not be revoked."
                        }
                    }.show()
            }.setNegativeButton("Close", null).show()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        HostEntry.track(this)
        pendingDocument = savedInstanceState?.getString("pendingDocument")
        val tvSettings = intent.getBooleanExtra(HostEntry.TV_SETTINGS, false)
        fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
        fun rounded(vararg colors: Int) = GradientDrawable(GradientDrawable.Orientation.TL_BR, colors).apply {
            cornerRadius = dp(13).toFloat()
        }
        title = "My server"
        val titleView = TextView(this).apply { text = "My server"; textSize = 28f; setTextColor(Color.WHITE) }
        val message = TextView(this).apply { textSize = 16f; setTextColor(Color.LTGRAY); accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
        libraryMessage = TextView(this).apply { accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
        val library = Button(this).apply {
            text = if (tvSettings) "＋  Add media" else "Add media from this device"
            setOnClickListener { chooseDocuments() }
        }
        val webDav = Button(this).apply { text = "Add WebDAV library"; setOnClickListener { chooseWebDav() } }
        val refresh = Button(this).apply {
            text = if (tvSettings) "↻  Scan library" else "Scan libraries again"
            setOnClickListener { refreshReadOnlyLibraries() }
        }
        val encoderMessage = TextView(this)
        val encoder = Button(this).apply {
            text = "Check H.264 encoder"
            setOnClickListener {
                isEnabled = false
                encoderMessage.text = "Encoding test frames…"
                lifecycleScope.launch {
                    try {
                        encoderMessage.text = AvcEncoderProbe.run(this@ServerActivity).message
                    } finally {
                        isEnabled = true
                    }
                }
            }
        }
        val enableDvr = CheckBox(this).apply {
            text = "Use a separate app-private folder for recordings"
            isChecked = HostVault.recordingEnabled(this@ServerActivity)
            setOnCheckedChangeListener { _, checked -> HostVault.setRecordingEnabled(this@ServerActivity, checked) }
        }
        val tuner = Button(this).apply { text = "Add HDHomeRun tuner"; setOnClickListener { chooseTuner() } }
        val start = Button(this).apply {
            text = "Start server"
            setOnClickListener {
                isEnabled = false
                startService(Intent(this@ServerActivity, ServerService::class.java))
            }
        }
        val stop = Button(this).apply {
            text = "Client only"
            setOnClickListener {
                fun stopAndReturn() {
                    stopService(Intent(this@ServerActivity, ServerService::class.java))
                    setResult(RESULT_OK, Intent().putExtra(HostEntry.MODE, HostEntry.CLIENT))
                    finish()
                }
                if (HostSession.state.value.address == null) stopAndReturn()
                else AlertDialog.Builder(this@ServerActivity).setTitle("Stop this server?")
                    .setMessage("Other devices will lose access and any current recording will stop.")
                    .setNegativeButton("Keep running", null)
                    .setPositiveButton("Stop server") { _, _ -> stopAndReturn() }.show()
            }
        }
        val lan = Button(this).apply {
            text = "Enable LAN sharing"
            setOnClickListener { if (HostSession.state.value.lan == null) chooseLan() else share("", 0, "") }
        }
        val pair = Button(this).apply {
            text = if (tvSettings) "Pair a device   ›" else "Pair a device by code"
            setOnClickListener { pair() }
        }
        val qr = Button(this).apply { text = "Show pairing QR code"; setOnClickListener { showLanCode() } }
        val devices = Button(this).apply { text = "Paired devices"; setOnClickListener { devices() } }
        fun openLibrary(label: String, mode: String) = Button(this).apply {
            text = label
            setOnClickListener {
                val address = HostSession.state.value.address ?: return@setOnClickListener
                val device = HostSession.credentials?.second ?: return@setOnClickListener
                val hostId = HostSession.state.value.hostId ?: return@setOnClickListener
                HostEntry.mode = HostEntry.LOCAL
                setResult(RESULT_OK, Intent().putExtra(HostEntry.MODE, mode)
                    .putExtra(HostEntry.ADDRESS, "http://$address").putExtra(HostEntry.DEVICE, device)
                    .putExtra(HostEntry.HOST_ID, hostId))
                finish()
            }
        }
        val open = openLibrary("Open local library", HostEntry.LOCAL)
        val mesh = openLibrary("Combine my libraries", HostEntry.MESH).apply {
            contentDescription = "Browse this device and selected paired libraries together"
        }
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val inset = dp(24)
            setPadding(inset, if (tvSettings) 0 else inset, inset, inset)
            if (!tvSettings) {
                addView(titleView)
                addView(message)
                addView(libraryMessage)
            }
        }
        fun styleButton(view: Button, primary: Boolean = false) {
            view.isAllCaps = false
            view.minHeight = dp(44)
            view.setTextColor(ColorStateList(
                arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf(android.R.attr.state_focused), intArrayOf()),
                intArrayOf(Color.LTGRAY, Color.BLACK, Color.WHITE)
            ))
            view.backgroundTintList = ColorStateList(
                arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf(android.R.attr.state_focused), intArrayOf()),
                intArrayOf(Color.rgb(43, 43, 43), Color.WHITE,
                    if (primary) Color.rgb(190, 34, 48) else Color.rgb(43, 55, 68))
            )
        }
        fun heading(label: String) = TextView(this).apply {
            text = label
            setTextColor(Color.WHITE)
            textSize = 20f
            setTypeface(typeface, Typeface.BOLD)
            setPadding(0, dp(16), 0, dp(8))
        }
        fun section(label: String, vararg views: View) = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(heading(label))
            for (view in views) {
                if (view is Button && view !is CheckBox) styleButton(view, view === start || view === open)
                addView(view)
            }
            content.addView(this)
        }
        val runningLabel = TextView(this).apply { textSize = 14f }
        val network = Switch(this).apply {
            text = "Allow other devices to connect"
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER_VERTICAL
            minHeight = dp(45)
            setOnClickListener {
                isChecked = HostSession.state.value.lan != null
                lan.performClick()
            }
        }
        val mediaSources: View
        val sharingControls: View
        val advanced = Button(this).apply { text = "Advanced settings   ›" }
        val dvr: View
        if (tvSettings) {
            listOf(start, library, refresh, stop, pair, qr, devices, advanced).forEach { styleButton(it) }
            content.addView(LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                background = rounded(Color.rgb(24, 57, 62), Color.rgb(25, 34, 49))
                setPadding(dp(20), dp(16), dp(20), dp(15))
                addView(runningLabel)
                titleView.setTypeface(titleView.typeface, Typeface.BOLD)
                addView(titleView)
                addView(message)
                addView(LinearLayout(this@ServerActivity).apply {
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(0, dp(6), 0, 0)
                    addView(start)
                    addView(library)
                    addView(refresh)
                    addView(stop)
                })
            })
            content.addView(heading("Home network"))
            sharingControls = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                background = rounded(Color.rgb(22, 29, 40), Color.rgb(22, 29, 40))
                setPadding(dp(14), dp(6), dp(14), dp(6))
                addView(network)
                addView(pair)
                addView(devices)
            }.also(content::addView)
            content.addView(advanced)
            content.addView(libraryMessage)
            mediaSources = section("Media and access", open, mesh, webDav, qr)
            dvr = section("Live TV and recordings", enableDvr, tuner)
        } else {
            section("Server controls", start, open, mesh)
            mediaSources = section("My media", library, refresh, webDav)
            sharingControls = section("Share on my home network", lan, pair, qr, devices)
            section("More options", advanced)
            dvr = section("Live TV and recordings", enableDvr, tuner)
        }
        val diagnostics = section("Diagnostics", encoder, encoderMessage)
        var showAdvanced = false
        dvr.visibility = View.GONE
        diagnostics.visibility = View.GONE
        advanced.setOnClickListener {
            showAdvanced = !showAdvanced
            dvr.visibility = if (showAdvanced) View.VISIBLE else View.GONE
            diagnostics.visibility = dvr.visibility
            advanced.text = if (showAdvanced) "Hide advanced settings" else "Advanced settings   ›"
            if (tvSettings) mediaSources.visibility = if (showAdvanced && HostSession.state.value.address != null) View.VISIBLE else View.GONE
        }
        if (!tvSettings) section("Switch back to watching", stop)
        val scroll = ScrollView(this).apply {
            isFillViewport = true
            fitsSystemWindows = true
            setBackgroundColor(Color.rgb(13, 13, 13))
            addView(content)
        }
        if (tvSettings) {
            scroll.setBackgroundColor(Color.TRANSPARENT)
            setContentView(LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                background = rounded(Color.rgb(12, 15, 20), Color.rgb(22, 31, 43))
                setPadding(dp(48), dp(16), dp(24), 0)
                addView(Button(this@ServerActivity).apply {
                    text = "←  Settings"
                    styleButton(this)
                    setOnClickListener { finish() }
                }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, dp(44)))
                addView(LinearLayout(this@ServerActivity).apply {
                    setPadding(0, dp(14), 0, 0)
                    addView(LinearLayout(this@ServerActivity).apply {
                        orientation = LinearLayout.VERTICAL
                        addView(heading("Settings"))
                        listOf("Account & profiles", "Appearance & playback", "My libraries", "Servers & devices", "Live TV", "Advanced")
                            .forEach { label ->
                                addView(Button(this@ServerActivity).apply {
                                    text = label
                                    gravity = Gravity.START or Gravity.CENTER_VERTICAL
                                    styleButton(this, label == "Servers & devices")
                                    setOnClickListener {
                                        HostEntry.selectSettingsPage(label)
                                        finish()
                                    }
                                }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(44)))
                            }
                    }, LinearLayout.LayoutParams(dp(225), LinearLayout.LayoutParams.MATCH_PARENT))
                    addView(scroll, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f))
                }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
            })
            (if (HostSession.state.value.address != null) library else start).requestFocus()
        } else setContentView(scroll)
        lifecycleScope.launch {
            HostSession.state.collect { status ->
                indexPendingDocument()
                val running = status.address != null
                val sharing = status.lan?.let { "Sharing on your network at $it" } ?: "Only this device can connect."
                runningLabel.text = if (running) "● Running on this TV" else status.phase
                runningLabel.setTextColor(if (running) Color.rgb(156, 231, 201) else Color.LTGRAY)
                if (tvSettings) titleView.text = getSharedPreferences("host_display", MODE_PRIVATE)
                    .getString("name", "Nerdflix TV") ?: "Nerdflix TV"
                message.text = if (tvSettings) listOfNotNull(status.error,
                    if (running) "Keep Nerdflix open while sharing or recording." else "Start the server to add media.",
                ).joinToString("\n") else listOfNotNull(
                    if (running) "Running on this device" else status.phase,
                    status.error,
                    if (running) sharing else null,
                    if (running) "Leaving Nerdflix stops the server. Keep it open while sharing or recording."
                    else "Start the server to add media. You can allow other devices to connect later.",
                    if (running) null else "For TV recordings, enable the recordings folder in advanced settings before starting."
                ).joinToString("\n")
                sharingControls.visibility = if (running) View.VISIBLE else View.GONE
                open.visibility = sharingControls.visibility
                mesh.visibility = sharingControls.visibility
                start.visibility = if (running) View.GONE else View.VISIBLE
                start.isEnabled = status.phase in setOf("Stopped", "Failed")
                if (tvSettings) {
                    library.visibility = sharingControls.visibility
                    refresh.visibility = sharingControls.visibility
                    network.isChecked = status.lan != null
                }
                stop.text = if (status.address != null || status.phase == "Starting")
                    "Stop server" else "Connect to a server"
                stop.isEnabled = status.phase != "Stopping"
                open.isEnabled = status.address != null
                mesh.isEnabled = status.address != null
                lan.text = if (status.lan == null) "Allow other devices to connect" else "Turn off network sharing"
                pair.visibility = if (status.lan == null) View.GONE else View.VISIBLE
                qr.visibility = pair.visibility
                lan.isEnabled = status.address != null
                pair.isEnabled = status.lan != null
                qr.isEnabled = pair.isEnabled
                if (lanCodeAddress != status.lan) {
                    lanCode?.dismiss()
                    lanCode = null
                    lanCodeAddress = null
                }
                devices.isEnabled = status.address != null
                mediaSources.visibility = if (running && (!tvSettings || showAdvanced)) View.VISIBLE else View.GONE
                enableDvr.isEnabled = status.phase in setOf("Stopped", "Failed")
                tuner.visibility = if (status.dvr) View.VISIBLE else View.GONE
            }
        }
        if (savedInstanceState == null && intent.getBooleanExtra(HostEntry.PAIR, false) && HostSession.state.value.lan != null) pair()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("pendingDocument", pendingDocument)
    }
}
