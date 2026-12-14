package com.nerdflix.tv

import com.nerdflix.host.readCombinedWatchlist
import com.nerdflix.host.writeCombinedWatchlist

import com.nerdflix.host.MediaOwner
import com.nerdflix.host.SourceConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class CombinedWatchlistTest {
    @Test
    fun editsGoOnlyToTheChosenSourceWithTheSameMediaId() {
        val loopback = InetAddress.getByName("127.0.0.1")
        ServerSocket(0, 4, loopback).use { first ->
            ServerSocket(0, 4, loopback).use { second ->
                val executor = Executors.newFixedThreadPool(2)
                try {
                    val seenFirst = executor.submit<List<Pair<String, String?>>> { serve(first, """{"watchlist":true}""") }
                    val seenSecond = executor.submit<List<Pair<String, String?>>> {
                        serve(second, """{"watchlist":false}""", """{"ok":true}""", """{"ok":true}""")
                    }
                    val a = SourceConnection(MediaOwner("a", "viewer-a", "movie", "7"), "http://127.0.0.1:${first.localPort}", "token-a")
                    val b = SourceConnection(MediaOwner("b", "viewer-b", "movie", "7"), "http://127.0.0.1:${second.localPort}", "token-b")
                    runBlocking {
                        assertTrue(a.readCombinedWatchlist())
                        assertFalse(b.readCombinedWatchlist())
                        b.writeCombinedWatchlist(true)
                        b.writeCombinedWatchlist(false)
                    }
                    assertEquals(listOf("GET /api/media/7 HTTP/1.1" to "Bearer token-a"), seenFirst.get(5, TimeUnit.SECONDS))
                    assertEquals(listOf(
                        "GET /api/media/7 HTTP/1.1" to "Bearer token-b",
                        "PUT /api/watchlist/7 HTTP/1.1" to "Bearer token-b",
                        "DELETE /api/watchlist/7 HTTP/1.1" to "Bearer token-b",
                    ), seenSecond.get(5, TimeUnit.SECONDS))
                    first.soTimeout = 200
                    assertThrows(SocketTimeoutException::class.java) { first.accept().close() }
                } finally {
                    executor.shutdownNow()
                }
            }
        }
    }

    private fun serve(server: ServerSocket, vararg replies: String): List<Pair<String, String?>> {
        server.soTimeout = 5000
        return replies.map { json ->
            server.accept().use { socket ->
                socket.soTimeout = 5000
                val input = socket.getInputStream().bufferedReader()
                val request = checkNotNull(input.readLine())
                val headers = generateSequence { input.readLine()?.takeIf(String::isNotEmpty) }
                    .associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
                repeat(headers["content-length"]?.toInt() ?: 0) { input.read() }
                val bytes = json.toByteArray()
                val output = socket.getOutputStream()
                output.write("HTTP/1.1 200 OK\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
                output.write(bytes)
                request to headers["authorization"]
            }
        }
    }
}
