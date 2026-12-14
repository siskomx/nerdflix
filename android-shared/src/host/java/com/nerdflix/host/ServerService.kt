package com.nerdflix.host

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.Network
import android.net.LinkProperties
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.URI
import java.util.Locale
import android.os.IBinder
import android.os.BatteryManager
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject

internal object NativeHost {
    init { System.loadLibrary("nerdflix_server_android") }
    external fun start(data: String, web: String, media: String, admin: String, device: String, recordings: String, documents: HostDocuments): String
    external fun stop(): String
    external fun status(): String
    external fun documentSources(): String
    external fun scanDocuments(source: String, name: String): String
    external fun addWebDav(address: String, username: String, password: String): String
    external fun setLan(address: String, port: Int, name: String): String
}

internal data class LocalHostStatus(val phase: String, val address: String? = null, val error: String? = null,
    val lan: String? = null, val hostId: String? = null, val dvr: Boolean = false)

internal object HostSession {
    private val updates = MutableStateFlow(LocalHostStatus("Stopped"))
    val state = updates.asStateFlow()
    val work = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    val mutex = Mutex()
    var credentials: Pair<String, String>? = null
    fun publish(status: LocalHostStatus) {
        HostEntry.rememberAddresses(status.address, status.lan, status.hostId)
        updates.value = status
    }

    fun parse(raw: String): LocalHostStatus {
        val value = JSONObject(raw)
        return LocalHostStatus(value.getString("state"), value.optJSONObject("server")?.optString("address"),
            value.optString("error").takeIf { it.isNotBlank() },
            value.optJSONObject("server")?.optJSONObject("lan")?.optString("address"),
            value.optJSONObject("server")?.optString("hostId"),
            value.optJSONObject("server")?.optJSONObject("capabilities")?.optBoolean("dvr") == true)
    }
}

internal class WebDavLibrary(val address: String, val user: String, val password: String) {
    val key: String
        get() = runCatching {
            val uri = URI(address)
            val scheme = uri.scheme.lowercase(Locale.ROOT)
            val host = uri.host.lowercase(Locale.ROOT)
            val port = uri.port.takeUnless { it == -1 || (scheme == "http" && it == 80) || (scheme == "https" && it == 443) }
            val path = uri.rawPath.let { if (it.endsWith('/')) it else "$it/" }
            "$scheme://$host${port?.let { ":$it" }.orEmpty()}$path"
        }.getOrDefault(address)

    fun scan(): Int {
        val response = JSONObject(NativeHost.addWebDav(address, user, password))
        check(!response.has("error")) { "Check the private WebDAV address, credentials and media folder." }
        return response.getInt("files")
    }
}

internal fun List<WebDavLibrary>.withLibrary(library: WebDavLibrary): List<WebDavLibrary> =
    (this + library).associateBy { it.key }.values.toList()

internal object HostVault {
    private const val alias = "nerdflix-local-host"

    fun recordingEnabled(context: Context) =
        context.getSharedPreferences("host_settings", Context.MODE_PRIVATE).getBoolean("recordings", false)

    fun setRecordingEnabled(context: Context, enabled: Boolean) {
        context.getSharedPreferences("host_settings", Context.MODE_PRIVATE).edit().putBoolean("recordings", enabled).apply()
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(alias, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
            generateKey()
        }
    }

    private fun webDavFile(context: Context) =
        AtomicFile(File(context.noBackupFilesDir, "nerdflix-host-webdav"))

    fun webDavLibraries(context: Context): List<WebDavLibrary> {
        val saved = read(webDavFile(context)) ?: return emptyList()
        val entries = if (saved.startsWith("{")) JSONArray().put(JSONObject(saved)) else JSONArray(saved)
        return List(entries.length()) { i ->
            val entry = entries.getJSONObject(i)
            WebDavLibrary(entry.getString("address"), entry.getString("user"), entry.getString("password"))
        }
    }

    fun saveWebDav(context: Context, library: WebDavLibrary) {
        val entries = JSONArray()
        for (entry in webDavLibraries(context).withLibrary(library)) {
            entries.put(JSONObject().put("address", entry.address).put("user", entry.user).put("password", entry.password))
        }
        write(webDavFile(context), entries.toString())
    }

    fun credentials(context: Context): Pair<String, String> {
        val file = AtomicFile(File(context.noBackupFilesDir, "nerdflix-host-credentials"))
        read(file)?.split('\n')?.let { return it[0] to it[1] }
        fun secret() = android.util.Base64.encodeToString(ByteArray(32).also(SecureRandom()::nextBytes),
            android.util.Base64.NO_WRAP or android.util.Base64.URL_SAFE)
        val values = secret() to secret()
        write(file, values.first + "\n" + values.second)
        return values
    }

    private fun read(file: AtomicFile): String? {
        if (!file.baseFile.exists()) return null
        val data = file.readFully()
        val ivSize = data.firstOrNull()?.toInt() ?: error("Empty encrypted record")
        require(ivSize in 12..16 && data.size > ivSize + 1)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, data, 1, ivSize))
        return String(cipher.doFinal(data, ivSize + 1, data.size - ivSize - 1), Charsets.UTF_8)
    }

    private fun write(file: AtomicFile, value: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val output = file.startWrite()
        try {
            output.write(byteArrayOf(cipher.iv.size.toByte()) + cipher.iv +
                cipher.doFinal(value.toByteArray(Charsets.UTF_8)))
            file.finishWrite(output)
        } catch (error: Exception) {
            file.failWrite(output)
            throw error
        }
    }
}

class ServerService : Service() {
    private var resourceMonitor: Job? = null
    private var startup: Job? = null
    private var documents: HostDocuments? = null
    @Volatile private var stopReason: String? = null

    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onLost(network: Network) = withdrawIfUnavailable()
        override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) = withdrawIfUnavailable()
    }

    override fun onCreate() {
        super.onCreate()
        runCatching { getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network) }
        resourceMonitor = HostSession.work.launch {
            while (isActive) {
                delay(30_000)
                if (HostSession.state.value.address != null) {
                    val reason = resourceLimit() ?: continue
                    stopReason = "Hosting stopped. $reason"
                    stopSelf()
                    break
                }
            }
        }
    }

    private fun resourceLimit(): String? {
        if (noBackupFilesDir.usableSpace < 64L * 1024 * 1024) {
            return "Free at least 64 MiB of device storage before starting the host."
        }
        val battery = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return null
        if (!battery.getBooleanExtra(BatteryManager.EXTRA_PRESENT, false) ||
            battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, -1) != 0) {
            return null
        }
        val low = if (battery.hasExtra(BatteryManager.EXTRA_BATTERY_LOW)) {
            battery.getBooleanExtra(BatteryManager.EXTRA_BATTERY_LOW, false)
        } else {
            val level = battery.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
            val scale = battery.getIntExtra(BatteryManager.EXTRA_SCALE, 0)
            level >= 0 && scale > 0 && level.toLong() * 100 <= scale.toLong() * 15
        }
        return if (low) "Connect to power or charge the battery before starting the host." else null
    }

    private fun withdrawIfUnavailable() {
        HostSession.work.launch {
            HostSession.mutex.withLock {
                val address = HostSession.state.value.lan?.substringBeforeLast(':') ?: return@withLock
                val present = runCatching { NetworkInterface.getByInetAddress(InetAddress.getByName(address)) != null }.getOrDefault(false)
                if (!present) {
                    val next = HostSession.parse(NativeHost.setLan("", 0, ""))
                    HostSession.publish(if (next.address != null) {
                        next.copy(error = "LAN sharing stopped when its address changed. Enable it again on the current network.")
                    } else {
                        HostSession.state.value.copy(error = next.error)
                    })
                }
            }
        }
    }

    private fun webAssets(): File {
        val version = assets.open("host-web-version").bufferedReader().use { it.readText().trim() }
        val versionName = Regex("[0-9a-f]{64}")
        require(version.matches(versionName))
        val parent = File(noBackupFilesDir, "host-web").apply { mkdirs() }
        val target = File(parent, version)
        if (target.isDirectory) return target
        val pending = java.nio.file.Files.createTempDirectory(parent.toPath(), ".extract-").toFile()
        fun copyFolder(source: String, dest: File) {
            val names = assets.list(source).orEmpty()
            for (name in names) {
                val child = File(dest, name)
                val asset = "$source/$name"
                if (assets.list(asset).orEmpty().isNotEmpty()) {
                    check(child.mkdir())
                    copyFolder(asset, child)
                } else assets.open(asset).use { input -> child.outputStream().use { output -> input.copyTo(output) } }
            }
        }
        try {
            copyFolder("host-web", pending)
            check(File(pending, "index.html").isFile)
            check(pending.renameTo(target))
            // Entries in this private directory are extracted copies of APK assets.
            parent.listFiles().orEmpty().filter { old -> old != target && old.name.matches(versionName) }
                .forEach { it.deleteRecursively() }
        } finally {
            if (pending.exists()) pending.deleteRecursively()
        }
        return target
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (startup?.isActive == true) return START_NOT_STICKY
        startup = HostSession.work.launch {
            val result = HostSession.mutex.withLock {
                if (HostSession.state.value.address != null) return@launch
                val reason = resourceLimit()
                if (reason != null) {
                    HostSession.publish(LocalHostStatus("Failed", error = reason))
                    return@launch
                }
                HostSession.publish(LocalHostStatus("Starting"))
                val result = runCatching {
                    val credentials = HostVault.credentials(this@ServerService)
                    val media = File(filesDir, "Local media").apply { mkdirs() }
                    val data = File(noBackupFilesDir, "host-data").apply { mkdirs() }
                    val recordings = if (HostVault.recordingEnabled(this@ServerService)) {
                        File(filesDir, "Recordings").apply { mkdirs() }
                    } else null
                    val storage = HostDocuments(applicationContext, recordings)
                    documents = storage
                    val outcome = HostSession.parse(NativeHost.start(data.path, webAssets().path, media.path, credentials.first, credentials.second, recordings?.path.orEmpty(), storage))
                    if (outcome.address != null) HostSession.credentials = credentials
                    else storage.close()
                    outcome
                }.getOrElse { LocalHostStatus("Failed", error = "Hosting could not start. Check the app build and available storage.") }
                HostSession.publish(result)
                result
            }
            if (result.address == null) return@launch
            val saved = HostSession.mutex.withLock {
                runCatching { HostVault.webDavLibraries(this@ServerService).map { it.key } }
            }
            var failed = saved.isFailure
            for (key in saved.getOrDefault(emptyList())) {
                ensureActive()
                HostSession.mutex.withLock {
                    if (HostSession.state.value.address != result.address) return@launch
                    failed = runCatching {
                        HostVault.webDavLibraries(this@ServerService).firstOrNull { it.key == key }?.scan()
                    }.isFailure || failed
                }
            }
            ensureActive()
            if (failed) HostSession.mutex.withLock {
                val current = HostSession.state.value
                if (current.address == result.address) {
                    HostSession.publish(current.copy(error = "Some saved WebDAV libraries are unavailable."))
                }
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        resourceMonitor?.cancel()
        startup?.cancel()
        runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network) }
        super.onDestroy()
        HostSession.work.launch {
            HostSession.mutex.withLock {
                HostSession.publish(LocalHostStatus("Stopping", lan = HostSession.state.value.lan))
                val stopped = runCatching { HostSession.parse(NativeHost.stop()) }
                    .map { outcome -> outcome.copy(error = outcome.error ?: stopReason) }
                    .getOrElse { LocalHostStatus("Failed", error = "Host shutdown did not complete cleanly.") }
                HostSession.publish(stopped)
                HostSession.credentials = null
                documents?.close()
                documents = null
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
