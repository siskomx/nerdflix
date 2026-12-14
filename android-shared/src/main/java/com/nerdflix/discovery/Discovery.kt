package com.nerdflix.discovery

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import com.nerdflix.host.HostEntry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.Proxy
import java.net.URL
import kotlin.coroutines.resume

private const val TYPE = "_nerdflix._tcp."

// Resolve one at a time. Older Android NSD implementations reject concurrent resolutions.
@Suppress("DEPRECATION")
private suspend fun resolve(manager: NsdManager, service: NsdServiceInfo): String? =
    suspendCancellableCoroutine { continuation ->
        try {
            manager.resolveService(service, object : NsdManager.ResolveListener {
                override fun onResolveFailed(info: NsdServiceInfo, code: Int) = continuation.resume(null)
                override fun onServiceResolved(info: NsdServiceInfo) {
                    val ip = info.host as? Inet4Address
                    continuation.resume(if (ip != null && ip.isSiteLocalAddress && info.port in 1..65535)
                        "${ip.hostAddress}:${info.port}" else null)
                }
            })
        } catch (_: RuntimeException) { continuation.resume(null) }
    }

private fun healthy(address: String): Boolean = runCatching {
    val http = URL("http://$address/api/health").openConnection(Proxy.NO_PROXY) as HttpURLConnection
    try {
        http.instanceFollowRedirects = false
        http.connectTimeout = 800
        http.readTimeout = 1200
        http.responseCode == 200 && http.inputStream.bufferedReader().use {
            val buf = CharArray(512)
            var n = 0
            while (n < buf.size) {
                val count = it.read(buf, n, buf.size - n)
                if (count <= 0) break
                n += count
            }
            n in 1 until buf.size && org.json.JSONObject(String(buf, 0, n)).opt("ok") == true
        }
    } finally { http.disconnect() }
}.getOrDefault(false)

/** Returns responsive address choices. Pairing still requires explicit approval. */
suspend fun advertisedServers(context: Context): List<String> = coroutineScope {
    val manager = context.applicationContext.getSystemService(NsdManager::class.java)
        ?: return@coroutineScope emptyList()
    val queue = Channel<NsdServiceInfo>(16)
    val listener = object : NsdManager.DiscoveryListener {
        override fun onServiceFound(info: NsdServiceInfo) { queue.trySend(info) }
        override fun onStartDiscoveryFailed(type: String, code: Int) { queue.close() }
        override fun onDiscoveryStopped(type: String) { queue.close() }
        override fun onDiscoveryStarted(type: String) {}
        override fun onStopDiscoveryFailed(type: String, code: Int) {}
        override fun onServiceLost(info: NsdServiceInfo) {}
    }
    val addresses = linkedSetOf<String>()
    try {
        manager.discoverServices(TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
        withTimeoutOrNull(3000) {
            for (info in queue) {
                resolve(manager, info)?.takeUnless(HostEntry::isOwnLanAddress)?.let { addresses.add(it) }
                if (addresses.size >= 16) break
            }
        }
    } catch (e: kotlinx.coroutines.CancellationException) { throw e }
      catch (_: RuntimeException) { /* Manual entry remains available. */ }
    finally {
        queue.close()
        runCatching { manager.stopServiceDiscovery(listener) }
    }
    addresses.map { address -> async(Dispatchers.IO) { address.takeIf { !HostEntry.isOwnLanAddress(it) && healthy(it) } } }
        .awaitAll().filterNotNull().filterNot(HostEntry::isOwnLanAddress).sorted()
}
