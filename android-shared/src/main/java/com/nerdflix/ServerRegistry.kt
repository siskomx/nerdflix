package com.nerdflix.host

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONArray
import org.json.JSONObject

data class RegisteredProfile(val label: String, val id: String, val credential: String, val serverProfileId: String? = null)
data class RegisteredServer(
    val id: String,
    val label: String,
    val origin: String,
    val local: Boolean,
    val verifiedIdentity: String? = null,
    val profiles: List<RegisteredProfile> = emptyList(),
    val selectedProfile: String? = null,
    val capabilities: Set<String> = emptySet(),
) {
    fun session(profileId: String? = selectedProfile): SourceConnection? =
        profiles.firstOrNull { it.id == profileId }?.let {
            SourceConnection(MediaOwner(id, it.id, "browse", ""), origin, it.credential)
        }
}

class ServerRegistry(context: Context) {
    private val directory = context.applicationContext.noBackupFilesDir
    private val file = AtomicFile(File(directory, "hybrid-server-registry"))
    private val backup = AtomicFile(File(directory, "hybrid-legacy-backup"))
    private val servers = linkedMapOf<String, RegisteredServer>()
    private val browserResets = linkedSetOf<String>()
    private var lastRemote: String? = null
    var current: String? = null
        private set

    init {
        if (file.baseFile.exists()) {
            val json = JSONObject(read(file))
            val resets = json.optJSONArray("browserResets") ?: JSONArray()
            for (index in 0 until resets.length()) checkedOrigin(resets.getString(index))?.let(browserResets::add)
            val rows = json.getJSONArray("servers")
            for (index in 0 until rows.length()) {
                val entry = rows.getJSONObject(index)
                val profiles = entry.getJSONArray("profiles")
                val origin = checkedOrigin(entry.getString("origin")) ?: continue
                val capabilities = entry.optJSONArray("capabilities") ?: JSONArray()
                val record = RegisteredServer(entry.getString("id"), entry.getString("label"), origin,
                    entry.getBoolean("local"), entry.optString("verified").nullIfBlank(),
                    (0 until profiles.length()).map { n ->
                        val profile = profiles.getJSONObject(n)
                        RegisteredProfile(profile.getString("label"), profile.getString("id"), profile.getString("credential"),
                            profile.optString("serverProfileId").nullIfBlank())
                    }, entry.optString("selectedProfile").nullIfBlank(),
                    (0 until capabilities.length()).map(capabilities::getString).toSet())
                servers[record.id] = record
            }
            current = json.optString("current").nullIfBlank()?.takeIf(servers::containsKey)
            lastRemote = json.optString("lastRemote").nullIfBlank()?.takeIf { servers[it]?.local == false }
        }
    }

    @Synchronized fun list(): List<RegisteredServer> = servers.values.toList()

    @Synchronized internal fun available(): List<RegisteredServer> {
        val running = HostEntry.runningHost.value
        return servers.values.filter { !it.local || running != null && it.id == running.id && it.origin == running.origin }
    }
    @Synchronized fun selected(): RegisteredServer? = current?.let(servers::get)
    @Synchronized fun migrate(origin: String, profiles: List<RegisteredProfile>, selectedProfile: String?, legacy: String) {
        if (servers.isNotEmpty() || file.baseFile.exists()) return
        val address = checkedOrigin(origin) ?: return
        if (!backup.baseFile.exists()) write(backup, legacy)
        val server = RegisteredServer(UUID.randomUUID().toString(), address, address, false,
            profiles = profiles, selectedProfile = selectedProfile)
        update(server)
    }

    @Synchronized fun choose(id: String): RegisteredServer? = servers[id]?.also {
        current = id
        if (!it.local) lastRemote = id
        persist()
    }

    @Synchronized fun ensureRemote(origin: String): RegisteredServer? {
        val address = checkedOrigin(origin) ?: return null
        val server = servers.values.firstOrNull { !it.local && it.origin == address }
            ?: RegisteredServer(UUID.randomUUID().toString(), address, address, false)
        return update(server)
    }

    @Synchronized fun enterLocal(origin: String, hostId: String, device: String): RegisteredServer? {
        val address = checkedOrigin(origin)?.takeIf { it.startsWith("http://127.0.0.1:") } ?: return null
        require(hostId.isNotBlank())
        val record = RegisteredServer("local:$hostId", "This device", address, true, hostId,
            listOf(RegisteredProfile("This device", "1", device, "1")), "1", setOf("directPlay"))
        if (selectLibrarySources(LibraryMode.SERVER, listOf(record), emptyList()) { device.isNotBlank() } == null) return null
        return update(record)
    }

    @Synchronized fun update(server: RegisteredServer): RegisteredServer {
        require(checkedOrigin(server.origin) == server.origin)
        // A paired remote keeps the original verified connection. A new authority
        // is a new entry until it has been paired independently.
        val old = servers[server.id]
        require(old == null || old.origin == server.origin || old.local && old.verifiedIdentity == server.verifiedIdentity)
        servers[server.id] = server
        current = server.id
        if (!server.local) lastRemote = server.id
        persist()
        return server
    }

    @Synchronized fun returnToClient(resetBrowser: Boolean = false): RegisteredServer? {
        if (resetBrowser) servers.values.filter { it.local }.mapTo(browserResets) { it.origin }
        servers.entries.removeAll { it.value.local }
        val remote = lastRemote?.let(servers::get) ?: servers.values.firstOrNull()
        current = remote?.id
        lastRemote = current
        persist()
        return remote
    }

    @Synchronized internal fun confirmProfile(session: SourceConnection, serverProfileId: String): Boolean {
        val server = servers[session.owner.serverId]?.takeIf { it.origin == session.origin } ?: return false
        val saved = server.profiles.firstOrNull {
            it.id == session.owner.profileId && session.matchesCredential(it.credential)
        } ?: return false
        val expected = saved.serverProfileId ?: saved.id.takeIf { it.toLongOrNull() != null }
        if (expected != null) return expected == serverProfileId
        servers[server.id] = server.copy(profiles = server.profiles.map {
            if (it == saved) it.copy(serverProfileId = serverProfileId) else it
        })
        persist()
        return true
    }

    @Synchronized fun rename(id: String, label: String): Boolean {
        val server = servers[id]?.takeUnless { it.local } ?: return false
        val name = label.trim().takeIf { it.isNotEmpty() && it.length <= 80 } ?: return false
        servers[id] = server.copy(label = name)
        persist()
        return true
    }

    @Synchronized fun rememberBrowserProfile(id: String, origin: String, profile: RegisteredProfile?) {
        val server = servers[id]?.takeIf { it.origin == origin } ?: return
        val updated = server.copy(profiles = listOfNotNull(profile), selectedProfile = profile?.id)
        if (updated != server) {
            servers[id] = updated
            persist()
        }
    }

    @Synchronized fun forget(id: String, resetBrowser: Boolean = false) {
        val server = servers[id]?.takeUnless { it.local } ?: return
        if (resetBrowser) browserResets.add(server.origin)
        servers.remove(id)
        if (lastRemote == id) lastRemote = null
        if (current == id) current = servers.keys.firstOrNull { servers[it]?.local == false }
        persist()
    }

    @Synchronized fun needsBrowserReset(origin: String): Boolean = origin in browserResets

    @Synchronized fun browserResetDone(origin: String) {
        if (browserResets.remove(origin)) persist()
    }

    private fun persist() {
        val rows = JSONArray()
        for (server in servers.values) {
            val profiles = JSONArray()
            for (profile in server.profiles) {
                profiles.put(JSONObject().put("label", profile.label).put("id", profile.id).put("credential", profile.credential)
                    .put("serverProfileId", profile.serverProfileId))
            }
            rows.put(JSONObject().put("id", server.id).put("label", server.label)
                .put("origin", server.origin).put("local", server.local).put("verified", server.verifiedIdentity)
                .put("selectedProfile", server.selectedProfile).put("capabilities", JSONArray(server.capabilities.toList()))
                .put("profiles", profiles))
        }
        write(file, JSONObject().put("current", current).put("servers", rows)
            .put("lastRemote", lastRemote).put("browserResets", JSONArray(browserResets.toList())).toString())
    }

    private fun key(): SecretKey {
        val alias = "nerdflix-server-registry"
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(alias, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
            generateKey()
        }
    }

    private fun read(file: AtomicFile): String {
        val bytes = file.readFully()
        val size = bytes[0].toInt()
        require(size in 12..16 && bytes.size > size + 1)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 1, size))
        return String(cipher.doFinal(bytes, size + 1, bytes.size - size - 1), Charsets.UTF_8)
    }

    private fun write(file: AtomicFile, text: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val output = file.startWrite()
        try {
            output.write(byteArrayOf(cipher.iv.size.toByte()) + cipher.iv + cipher.doFinal(text.toByteArray(Charsets.UTF_8)))
            file.finishWrite(output)
        } catch (error: Exception) {
            file.failWrite(output)
            throw error
        }
    }

    private fun String.nullIfBlank() = takeIf { it.isNotBlank() && it != "null" }
}
