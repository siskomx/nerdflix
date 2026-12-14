package com.nerdflix.tv

import com.nerdflix.host.HostEntry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket

/** Looks for Nerdflix servers on this TV's /24 network: ports 8090 and 8080, confirmed by GET /api/health = {"ok":true}. Returns "ip:port" strings. */
suspend fun findServers(ports: List<Int> = listOf(8090, 8080)): List<String> = withContext(Dispatchers.IO) {
    val mine = runCatching {
        NetworkInterface.getNetworkInterfaces().toList().filter { it.isUp && !it.isLoopback }
            .flatMap { it.inetAddresses.toList() }.filterIsInstance<Inet4Address>().firstOrNull { it.isSiteLocalAddress }?.hostAddress
    }.getOrNull() ?: return@withContext emptyList()
    val gate = Semaphore(64)
    coroutineScope {
        subnetHosts(mine).flatMap { host ->
            ports.filterNot { port -> HostEntry.isOwnLanAddress("$host:$port") }
                .map { port -> async { gate.withPermit { probe(host, port) } } }
        }.awaitAll().filterNotNull().filterNot(HostEntry::isOwnLanAddress)
    }
}

private fun probe(host: String, port: Int): String? = try {
    Socket().use { it.connect(InetSocketAddress(host, port), 400) }
    val c = java.net.URL("http://$host:$port/api/health").openConnection() as java.net.HttpURLConnection
    c.connectTimeout = 800; c.readTimeout = 1200
    val ok = c.responseCode == 200 && c.inputStream.bufferedReader().readText().contains("\"ok\":true")
    c.disconnect()
    if (ok) "$host:$port" else null
} catch (e: Exception) { null }
