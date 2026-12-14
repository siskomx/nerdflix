package com.nerdflix.tv

import com.nerdflix.host.MediaOwner
import com.nerdflix.host.SourceConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.concurrent.thread
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test

class GuideOwnershipTest {
    private data class Request(val operation: String, val authorization: String?, val body: String)

    @Test
    fun guidePreviewAndRecordingStayWithTheSourceAfterSwitchingLibraries() {
        val aRequests = ConcurrentLinkedQueue<Request>()
        val bRequests = ConcurrentLinkedQueue<Request>()
        val a = fixture(aRequests)
        val b = fixture(bRequests)
        val oldBase = Api.base
        val oldToken = Api.token
        try {
            val origin = "http://127.0.0.1:${a.localPort}"
            Api.base = origin
            Api.token = "profile-a"
            val source = SourceConnection(MediaOwner("a", "profile-a", "guide", ""), origin, Api.token)
            val owner = Api.mediaOwner("guide", "", source)
            runBlocking {
                val channel = Api.liveGuide(owner = owner).single()
                val recording = Api.recordings(owner).single()
                Api.base = "http://127.0.0.1:${b.localPort}"
                Api.token = "profile-b"
                assertEquals(emptyList<LibChannel>(), Api.libraryGuide(null, owner))
                assertEquals(MediaOwner("a", "profile-a", "live", "-7"), owner.item(channel.asItem()).source?.owner)
                val liveOwner = owner.forMedia("live", channel.id.toString())
                val preview = Api.livePlayback(channel.id, owner = liveOwner)
                assertEquals("$origin/api/hls/fixture/index.m3u8", liveOwner.absolute(preview.url))
                Api.stopSession(liveOwner, requireNotNull(preview.sid))
                Api.record(liveOwner, channel.id, channel.name, 1000, 2000)
                Api.deleteRecording(owner.forMedia("recording", recording.id.toString()), recording.id)
            }
            assertEquals(emptyList<Request>(), bRequests.toList())
            assertEquals(listOf(
                "GET /api/live/guide",
                "GET /api/recordings",
                "GET /api/tv/guide",
                "POST /api/live/channels/7/playback",
                "DELETE /api/hls/fixture",
                "POST /api/recordings",
                "DELETE /api/recordings/7",
            ), aRequests.map { it.operation })
            assertEquals(setOf("Bearer profile-a"), aRequests.map { it.authorization }.toSet())
            val preview = Json.parseToJsonElement(aRequests.single { it.operation == "POST /api/live/channels/7/playback" }.body).jsonObject
            assertEquals("mpegts", preview.getValue("transport").jsonPrimitive.content)
            val schedule = Json.parseToJsonElement(aRequests.single { it.operation == "POST /api/recordings" }.body).jsonObject
            assertEquals("7", schedule.getValue("channelId").jsonPrimitive.content)
            assertEquals("Fixture channel", schedule.getValue("title").jsonPrimitive.content)
        } finally {
            Api.base = oldBase
            Api.token = oldToken
            a.close()
            b.close()
        }
    }

    private fun fixture(requests: ConcurrentLinkedQueue<Request>): ServerSocket {
        val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        thread(isDaemon = true, name = "guide-fixture") {
            while (!server.isClosed) {
                val client = try {
                    server.accept()
                } catch (e: SocketException) {
                    if (server.isClosed) break else throw e
                }
                client.use { socket ->
                    socket.soTimeout = 5000
                    val input = socket.getInputStream().bufferedReader()
                    val operation = checkNotNull(input.readLine()).substringBeforeLast(' ').substringBefore('?')
                    val headers = generateSequence { input.readLine()?.takeIf(String::isNotEmpty) }
                        .associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
                    val body = CharArray(headers["content-length"]?.toInt() ?: 0) { input.read().toChar() }
                    requests.add(Request(operation, headers["authorization"], body.concatToString()))
                    val response = when (operation) {
                        "GET /api/live/guide" -> """{"channels":[{"id":7,"number":1,"name":"Fixture channel"}]}"""
                        "GET /api/recordings" -> """{"recordings":[{"id":7,"title":"Previous recording","start":10,"stop":20}]}"""
                        "GET /api/tv/guide" -> "[]"
                        "POST /api/live/channels/7/playback" ->
                            """{"mode":"hls","url":"/api/hls/fixture/index.m3u8","sid":"fixture"}"""
                        else -> "{}"
                    }.toByteArray()
                    val output = socket.getOutputStream()
                    output.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${response.size}\r\nConnection: close\r\n\r\n".toByteArray())
                    output.write(response)
                }
            }
        }
        return server
    }
}
