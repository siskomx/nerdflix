package com.nerdflix.tv

import com.nerdflix.host.MediaOwner
import com.nerdflix.host.SourceConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

class HomeOwnershipTest {
    @Test
    fun continueActionsUseTheLibraryThatSuppliedTheCards() {
        val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1")).apply { soTimeout = 5000 }
        val listener = Executors.newSingleThreadExecutor()
        val home = """{
            "layout":[{"source":"continueWatching","title":"Continue"}],
            "continueWatching":[{"id":7,"type":"movie","title":"Film","poster":"/poster.jpg"}],
            "continueExtras":[{"type":"book","id":7,"title":"Book","sub":"Author","href":"#/book/7","pct":0.3}]
        }"""
        val observed = listener.submit<List<Pair<String, String?>>> {
            listOf(home, "{}", "{}").map { json ->
                server.accept().use { socket ->
                    socket.soTimeout = 5000
                    val input = socket.getInputStream().bufferedReader()
                    val request = checkNotNull(input.readLine()).substringBeforeLast(' ')
                    val headers = generateSequence { input.readLine()?.takeIf(String::isNotEmpty) }
                        .associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
                    val bytes = json.toByteArray()
                    val output = socket.getOutputStream()
                    output.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
                    output.write(bytes)
                    request to headers["authorization"]
                }
            }
        }
        val oldBase = Api.base
        val oldToken = Api.token
        try {
            val origin = "http://127.0.0.1:${server.localPort}"
            Api.base = origin
            Api.token = "profile-a"
            val source = SourceConnection(MediaOwner("a", "profile-a", "home", ""), origin, Api.token)
            val owner = Api.mediaOwner("home", "", source)
            runBlocking {
                val row = Api.home(owner).rows.single()
                Api.base = "http://127.0.0.1:1"
                Api.token = "profile-b"
                val movie = row.items.single()
                assertEquals(MediaOwner("a", "profile-a", "movie", "7"), movie.source?.owner)
                assertEquals("$origin/api/img/w342/poster.jpg", Api.image(movie))
                Api.dismissHistory(owner, movie.id)
                Api.dismissContinue(owner, row.extras.single())
            }
            assertEquals(listOf(
                "GET /api/home" to "Bearer profile-a",
                "DELETE /api/history/7" to "Bearer profile-a",
                "DELETE /api/continue/book/7" to "Bearer profile-a",
            ), observed.get(5, TimeUnit.SECONDS))
        } finally {
            Api.base = oldBase
            Api.token = oldToken
            server.close()
            listener.shutdownNow()
        }
    }
}
