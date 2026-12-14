package com.nerdflix.tv

import android.content.Context
import android.util.AtomicFile
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.URI
import java.net.UnknownHostException
import java.security.MessageDigest
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.Dns
import okhttp3.OkHttpClient

internal fun offlineLiveFailure(error: IOException): Boolean =
    error is SocketTimeoutException || error is SocketException || error is UnknownHostException

private fun isPublicAddress(address: InetAddress): Boolean {
    if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
        address.isSiteLocalAddress || address.isMulticastAddress) return false
    val bytes = address.address.map { it.toInt() and 0xff }
    return when (bytes.size) {
        4 -> bytes[0] in 1..223 && bytes[0] != 127 &&
            !(bytes[0] == 100 && bytes[1] in 64..127) &&
            !(bytes[0] == 192 && bytes[1] == 0) &&
            !(bytes[0] == 198 && bytes[1] in 18..19)
        16 -> bytes[0] in 0x20..0x3f
        else -> false
    }
}

internal fun offlineLiveAddress(raw: String): String? = runCatching {
    val url = URI(raw)
    val host = url.host?.trim('[', ']')?.trimEnd('.') ?: return null
    if (url.scheme !in setOf("http", "https") || url.rawUserInfo != null ||
        url.rawQuery != null || url.rawFragment != null || url.port !in -1..65535 || url.port == 0) return null
    val numeric = host.contains(':') || host.all { it in '0'..'9' || it == '.' }
    if (numeric) {
        if (!isPublicAddress(InetAddress.getByName(host))) return null
    } else if (!host.contains('.') || host.substringAfterLast('.').lowercase() in
        setOf("local", "localhost", "internal", "lan", "home", "test", "invalid", "onion")) return null
    url.toASCIIString()
}.getOrNull()

// The offline path connects to the station with no server credentials. Restrict
// DNS results for every media request, including URLs from a station playlist.
internal val offlineLiveClient = OkHttpClient.Builder()
    .proxy(Proxy.NO_PROXY)
    .followRedirects(false)
    .followSslRedirects(false)
    .addInterceptor { request ->
        if (offlineLiveAddress(request.request().url.toString()) == null) throw IOException("Unapproved live stream address")
        request.proceed(request.request())
    }
    .dns(object : Dns {
        override fun lookup(hostname: String): List<InetAddress> =
            Dns.SYSTEM.lookup(hostname).also { addresses ->
                if (addresses.any { !isPublicAddress(it) }) throw UnknownHostException(hostname)
            }
    })
    .build()

@Serializable
private data class OfflineLineup(val savedAt: Long, val language: String, val country: String, val channels: List<LiveChannel>)

internal object OfflineLiveChannels {
    private const val maxAge = 24 * 60 * 60 * 1000L
    private val json = Json { ignoreUnknownKeys = true }
    private fun digest(text: String) =
        MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }
    private fun serverKey(owner: Api.PlaybackOwner) =
        owner.connection?.owner?.serverId ?: owner.origins.sorted().joinToString("\n")
    private fun ownerKey(owner: Api.PlaybackOwner) =
        digest(serverKey(owner)) + "-" + digest(owner.connection?.owner?.profileId.orEmpty() + "\n" + owner.credential)
    private fun directory(context: Context) = File(context.noBackupFilesDir, "offline-live")
    private fun snapshot(context: Context, owner: Api.PlaybackOwner, radio: String) =
        AtomicFile(File(directory(context), ownerKey(owner) + "-" + if (radio == "only") "radio" else "tv"))

    @Synchronized
    fun save(context: Context, owner: Api.PlaybackOwner, radio: String, language: String, country: String, guide: LiveGuide) {
        if (owner.credential.isBlank()) return
        val file = snapshot(context, owner, radio)
        val channels = guide.channels.mapNotNull { channel ->
            val url = channel.publicUrl?.let(::offlineLiveAddress) ?: return@mapNotNull null
            if (channel.available == 0) return@mapNotNull null
            channel.copy(logo = null, slots = emptyList(), publicUrl = url)
        }
        runCatching {
            if (channels.isEmpty()) {
                file.delete()
            } else {
                val record = OfflineLineup(System.currentTimeMillis(), language, country, channels)
                directory(context).mkdirs()
                val output = file.startWrite()
                try {
                    output.write(json.encodeToString(OfflineLineup.serializer(), record).toByteArray(Charsets.UTF_8))
                    file.finishWrite(output)
                } catch (error: IOException) {
                    file.failWrite(output)
                    throw error
                }
            }
        }
    }

    @Synchronized
    fun load(context: Context, owner: Api.PlaybackOwner, radio: String, language: String, country: String): LiveGuide? {
        val lineup = read(context, owner, radio) ?: return null
        if (language.isNotBlank() && language != lineup.language) return null
        val channels = lineup.channels.filter { country.isBlank() || it.country == country }
        return LiveGuide(channels, countries = lineup.channels.mapNotNull { it.country }.distinct().sorted())
    }

    @Synchronized
    fun stream(context: Context, owner: Api.PlaybackOwner, radio: String, channelId: Int): String? =
        read(context, owner, radio)?.channels?.firstOrNull { it.id == channelId }?.publicUrl

    private fun read(context: Context, owner: Api.PlaybackOwner, radio: String): OfflineLineup? {
        val file = snapshot(context, owner, radio)
        val record = runCatching { json.decodeFromString(OfflineLineup.serializer(), file.readFully().decodeToString()) }.getOrNull()
            ?: return null
        if (System.currentTimeMillis() - record.savedAt !in 0..maxAge) {
            runCatching { file.delete() }
            return null
        }
        return record.copy(channels = record.channels.filter { it.publicUrl?.let(::offlineLiveAddress) != null })
    }

    @Synchronized
    fun clear(context: Context, owner: Api.PlaybackOwner) = clearFiles(context, ownerKey(owner) + "-")

    @Synchronized
    fun forget(context: Context, serverId: String) = clearFiles(context, digest(serverId) + "-")

    private fun clearFiles(context: Context, prefix: String) {
        directory(context).listFiles().orEmpty().filter { it.name.startsWith(prefix) }.forEach { it.delete() }
    }
}
