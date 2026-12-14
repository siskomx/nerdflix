package com.nerdflix.tv

import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LivePlaybackTest {
    @Test
    fun dvdSubtitleUsesTheAdvertisedIndexAndOffClearsIt() {
        val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val listener = Executors.newSingleThreadExecutor()
        val requests = listener.submit<List<Triple<String, String?, JsonObject>>> {
            List(3) {
                server.accept().use { socket ->
                    socket.soTimeout = 5000
                    val input = socket.getInputStream().bufferedReader()
                    val request = checkNotNull(input.readLine())
                    val headers = generateSequence { input.readLine()?.takeIf(String::isNotEmpty) }
                        .associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
                    val payload = CharArray(headers.getValue("content-length").toInt())
                    var offset = 0
                    while (offset < payload.size) {
                        val read = input.read(payload, offset, payload.size - offset)
                        check(read > 0) { "Incomplete request body" }
                        offset += read
                    }
                    val body = Json.decodeFromString<JsonObject>(payload.concatToString())
                    val response = if (body["replace"]?.jsonPrimitive?.content == "with-subtitles") {
                        """{"mode":"hls","url":"/api/hls/off/index.m3u8","sid":"off"}"""
                    } else {
                        val sid = if ("sub" in body) "with-subtitles" else "initial"
                        """{"mode":"hls","url":"/api/hls/$sid/index.m3u8","sid":"$sid","subTracks":[{"index":2,"lang":"jpn","codec":"dvd_subtitle"}]}"""
                    }
                    val output = socket.getOutputStream().bufferedWriter()
                    output.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${response.toByteArray().size}\r\nConnection: close\r\n\r\n")
                    output.write(response)
                    output.flush()
                    Triple(request, headers["authorization"], body)
                }
            }
        }

        val originalBase = Api.base
        val originalToken = Api.token
        val originalAlternates = Api.alt
        try {
            Api.base = "http://127.0.0.1:${server.localPort}"
            Api.token = "fixture-tv-token"
            Api.alt = emptyList()
            runBlocking {
                val initial = Api.livePlayback(7)
                val track = initial.subTracks.single().asTrack(0, "Subtitle")
                assertEquals(Track(2, "JPN · dvd_subtitle", "jpn"), track)
                val selected = Api.livePlayback(7, replace = initial.sid, sub = track.index)
                assertEquals("with-subtitles", selected.sid)
                val off = Api.livePlayback(7, replace = selected.sid)
                assertEquals("off", off.sid)
                assertTrue(off.subTracks.isEmpty())
            }
            val bodies = listOf("""{"transport":"mpegts"}""", """{"transport":"mpegts","replace":"initial","sub":2}""", """{"transport":"mpegts","replace":"with-subtitles"}""")
            val expected = bodies.map {
                Triple("POST /api/live/channels/7/playback HTTP/1.1", "Bearer fixture-tv-token", Json.decodeFromString<JsonObject>(it))
            }
            assertEquals(expected, requests.get(5, TimeUnit.SECONDS))
        } finally {
            Api.base = originalBase
            Api.token = originalToken
            Api.alt = originalAlternates
            server.close()
            listener.shutdownNow()
        }
    }
}
