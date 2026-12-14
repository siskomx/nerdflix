package com.nerdflix.host

import java.io.IOException
import java.net.Proxy
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

private fun SourceConnection.watchlistMediaId(): Long =
    requireNotNull(owner.mediaId.toLongOrNull()?.takeIf { it > 0 })

internal suspend fun SourceConnection.readCombinedWatchlist(): Boolean {
    val media = combinedRequest("GET", "/api/media/${watchlistMediaId()}")
    return Json.parseToJsonElement(media).jsonObject.getValue("watchlist").jsonPrimitive.boolean
}

internal suspend fun SourceConnection.writeCombinedWatchlist(saved: Boolean) {
    val method = if (saved) "PUT" else "DELETE"
    val body = combinedRequest(method, "/api/watchlist/${watchlistMediaId()}", if (saved) "{}" else null)
    check(Json.parseToJsonElement(body).jsonObject.getValue("ok").jsonPrimitive.boolean)
}

private val combinedClient = OkHttpClient.Builder()
    .proxy(Proxy.NO_PROXY)
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    // A saved source can go idle between queries. Start each request with a
    // fresh connection instead of retrying a mutation on a stale connection.
    .connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS))
    .callTimeout(4500, TimeUnit.MILLISECONDS)
    .build()

internal class CombinedHttpError(val status: Int) : IOException("HTTP $status")

internal suspend fun SourceConnection.combinedRequest(method: String, path: String, json: String? = null): String =
    suspendCancellableCoroutine { continuation ->
        val running = HostEntry.runningHost.value
        if (owner.serverId.startsWith("local:") &&
            (running == null || running.id != owner.serverId || running.origin != origin)) {
            continuation.resumeWithException(IOException("Local library unavailable"))
            return@suspendCancellableCoroutine
        }
        val request = Request.Builder().url(url(path).toString())
            .method(method, json?.toRequestBody("application/json".toMediaType()))
        authorizationHeader()?.let { request.header("Authorization", it) }
        val call = combinedClient.newCall(request.build())
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                continuation.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                val result = runCatching {
                    response.use {
                        if (!it.isSuccessful) throw CombinedHttpError(it.code)
                        it.body?.string().orEmpty()
                    }
                }
                result.fold(continuation::resume, continuation::resumeWithException)
            }
        })
    }
