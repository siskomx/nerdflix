package com.nerdflix.host

import java.io.IOException
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URI
import java.util.Locale
import java.util.UUID

data class MediaOwner(val serverId: String, val profileId: String, val mediaKind: String, val mediaId: String)

class SourceConnection(val owner: MediaOwner, val origin: String, internal val credential: String) {
    internal val sessionGeneration by lazy { UUID.randomUUID().toString() }
    internal fun matchesCredential(value: String) = credential == value
    fun forMedia(kind: String, id: String) = SourceConnection(owner.copy(mediaKind = kind, mediaId = id), origin, credential)
    internal fun authorizationHeader(): String? = credential.takeIf(String::isNotBlank)?.let { "Bearer $it" }

    fun url(path: String): URI {
        val base = URI(checkedOrigin(origin) ?: error("Invalid server origin"))
        val target = base.resolve(URI(path))
        require(checkedOrigin("${target.scheme}://${target.rawAuthority}") == base.toString()) { "Unexpected media origin" }
        return target
    }

    fun request(method: String, path: String, body: String? = null, timeout: Int = 4500): String {
        val target = url(path)
        val connection = target.toURL().openConnection(Proxy.NO_PROXY) as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = timeout
            connection.readTimeout = timeout
            connection.requestMethod = method
            authorizationHeader()?.let { connection.setRequestProperty("Authorization", it) }
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            if (connection.responseCode !in 200..299) throw IOException("HTTP ${connection.responseCode}")
            return connection.inputStream.bufferedReader().readText()
        } finally { connection.disconnect() }
    }
}

fun checkedOrigin(input: String): String? = runCatching {
    val url = URI(input.trim().trimEnd('/'))
    require(url.scheme in setOf("http", "https") && url.host != null && url.userInfo == null)
    require(url.rawPath.isNullOrEmpty() && url.rawQuery == null && url.rawFragment == null)
    require(url.port in -1..65535 && url.port != 0)
    val defaultPort = if (url.scheme == "http") 80 else 443
    val port = if (url.port == defaultPort) -1 else url.port
    URI(url.scheme, null, url.host.lowercase(Locale.ROOT), port, null, null, null).toString()
}.getOrNull()
