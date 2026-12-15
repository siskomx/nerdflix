package com.nerdflix.host

import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.widget.ImageView
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import android.os.Bundle
import android.app.AlertDialog
import android.view.View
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
            libraryMessage.text = "No private IPv4 interface is available."
            return
        }
        AlertDialog.Builder(this).setTitle("Choose a trusted LAN interface")
            .setItems(addresses.toTypedArray()) { _, index ->
                val prefs = getSharedPreferences("host_display", MODE_PRIVATE)
                val name = EditText(this).apply { setText(prefs.getString("name", "nerdflix-tv")); hint = "Friendly DNS-SD name" }
                val port = EditText(this).apply { hint = "Port (0 chooses an available port)"; setText("0"); inputType = InputType.TYPE_CLASS_NUMBER }
                val message = TextView(this).apply { accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }.apply { text = "HTTP is for trusted LAN use. Pair each device explicitly." }
                val inputs = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; addView(message); addView(name); addView(port) }
                AlertDialog.Builder(this).setTitle("Enable LAN sharing").setView(inputs).setNegativeButton("Cancel", null)
                    .setPositiveButton("Enable") { _, _ ->
                        val label = name.text.toString().trim()
                        val selectedPort = port.text.toString().toIntOrNull()
                        if (selectedPort == null || selectedPort !in 0..65535 || !label.matches(Regex("[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?"))) {
                            libraryMessage.text = "Choose a valid name and port."
                        } else {
                            prefs.edit().putString("name", label).apply()
                            share(addresses[index], selectedPort, label)
                        }
                    }.show()
            }.show()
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
        lanCode = AlertDialog.Builder(this).setTitle("Pair over the LAN").setView(content)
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
                AlertDialog.Builder(this@ServerActivity).setTitle("Approve device").setView(input)
                    .setNegativeButton("Cancel", null).setPositiveButton("Approve") { _, _ ->
                        val code = input.text.toString().trim()
                        if (!code.matches(Regex("[0-9]{6}"))) return@setPositiveButton
                        lifecycleScope.launch {
                            val accepted = runCatching { admin("POST", "pair/approve", JSONObject()
                                .put("code", code).put("profileId", profiles.getJSONObject(index).getLong("id"))) }.isSuccess
                            libraryMessage.text = if (accepted) "Device approved." else "Code expired, unavailable, or already used."
                        }
                    }.show()
            }.show()
    }

    private fun devices() = lifecycleScope.launch {
        val devices = runCatching { JSONArray(admin("GET", "devices")) }.getOrNull() ?: return@launch
        val rows = (0 until devices.length()).map(devices::getJSONObject).filter { it.optString("name") != "This device" }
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
        title = "Servers"
        val titleView = TextView(this).apply { text = "Servers & libraries"; textSize = 28f; setTextColor(Color.WHITE) }
        val message = TextView(this)
        libraryMessage = TextView(this).apply { accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
        val library = Button(this).apply {
            text = "Add read-only library"
            setOnClickListener { chooseDocuments() }
        }
        val webDav = Button(this).apply { text = "Add WebDAV library"; setOnClickListener { chooseWebDav() } }
        val refresh = Button(this).apply {
            text = "Refresh read-only libraries"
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
            text = "Start hosting"
            setOnClickListener {
                isEnabled = false
                startService(Intent(this@ServerActivity, ServerService::class.java))
            }
        }
        val stop = Button(this).apply {
            text = "Client only"
            setOnClickListener {
                stopService(Intent(this@ServerActivity, ServerService::class.java))
                setResult(RESULT_OK, Intent().putExtra(HostEntry.MODE, HostEntry.CLIENT))
                finish()
            }
        }
        val lan = Button(this).apply {
            text = "Enable LAN sharing"
            setOnClickListener { if (HostSession.state.value.lan == null) chooseLan() else share("", 0, "") }
        }
        val pair = Button(this).apply { text = "Approve a pairing code"; setOnClickListener { pair() } }
        val qr = Button(this).apply { text = "Show pairing QR code"; setOnClickListener { showLanCode() } }
        val devices = Button(this).apply { text = "Connected devices"; setOnClickListener { devices() } }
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
        val mesh = openLibrary("Mesh · browse paired libraries", HostEntry.MESH).apply {
            contentDescription = "Mesh: browse this device and selected paired libraries"
        }
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val inset = (24 * resources.displayMetrics.density).toInt()
            setPadding(inset, inset, inset, inset)
            addView(titleView)
            addView(message)
            addView(libraryMessage)
        }
        fun section(label: String, vararg views: View) = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(TextView(context).apply {
                text = label
                textSize = 20f
                setPadding(0, (16 * resources.displayMetrics.density).toInt(), 0, 0)
            })
            for (view in views) {
                if (view is Button && view !is CheckBox) {
                    view.isAllCaps = false
                    view.minHeight = (48 * resources.displayMetrics.density).toInt()
                    view.setTextColor(android.content.res.ColorStateList(
                        arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf(android.R.attr.state_focused), intArrayOf()),
                        intArrayOf(Color.LTGRAY, Color.BLACK, Color.WHITE)
                    ))
                    view.backgroundTintList = android.content.res.ColorStateList(
                        arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf(android.R.attr.state_focused), intArrayOf()),
                        intArrayOf(Color.rgb(43, 43, 43), Color.WHITE,
                            if (view === start || view === open) Color.rgb(190, 34, 48) else Color.rgb(56, 56, 60))
                    )
                }
                addView(view)
            }
            content.addView(this)
        }
        section("Host this device", start, stop, open, mesh)
        val mediaSources = section("Media sources", library, webDav, refresh)
        section("Live TV and recordings", enableDvr, tuner)
        section("LAN sharing and pairing", lan, qr, pair, devices)
        section("Diagnostics", encoder, encoderMessage)
        setContentView(ScrollView(this).apply {
            fitsSystemWindows = true
            setBackgroundColor(Color.rgb(13, 13, 13))
            addView(content)
        })
        lifecycleScope.launch {
            HostSession.state.collect { status ->
                indexPendingDocument()
                val mode = when {
                    status.address != null && HostEntry.mode == HostEntry.MESH -> "Mesh"
                    status.address != null -> "Host this device"
                    else -> "Client only"
                }
                val sharing = status.lan?.let { "LAN sharing enabled at $it" } ?: "LAN sharing off"
                message.text = listOfNotNull(mode + " · " + status.phase, sharing,
                    "Free: ${noBackupFilesDir.usableSpace / (1024 * 1024)} MiB",
                    status.error, if (status.address == null) "Start hosting to add media. LAN sharing is optional."
                    else "Keep Nerdflix visible while hosting. Use Mesh to include paired servers.").joinToString("\n")
                start.isEnabled = status.phase in setOf("Stopped", "Failed")
                stop.text = if (status.address != null || status.phase == "Starting")
                    "Stop hosting and switch to Client only" else "Client only"
                stop.isEnabled = status.phase != "Stopping"
                open.isEnabled = status.address != null
                mesh.isEnabled = status.address != null
                lan.text = if (status.lan == null) "Enable LAN sharing" else "Disable LAN sharing"
                lan.isEnabled = status.address != null
                pair.isEnabled = status.lan != null
                qr.isEnabled = pair.isEnabled
                if (lanCodeAddress != status.lan) {
                    lanCode?.dismiss()
                    lanCode = null
                    lanCodeAddress = null
                }
                devices.isEnabled = status.address != null
                mediaSources.visibility = if (status.address != null) View.VISIBLE else View.GONE
                enableDvr.isEnabled = status.phase in setOf("Stopped", "Failed")
                tuner.visibility = if (status.dvr) View.VISIBLE else View.GONE
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("pendingDocument", pendingDocument)
    }
}
