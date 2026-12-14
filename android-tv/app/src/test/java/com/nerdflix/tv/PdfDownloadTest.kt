package com.nerdflix.tv

import com.nerdflix.host.MediaOwner
import com.nerdflix.host.SourceConnection
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

class PdfDownloadTest {
    @Test
    fun rejectedLinkAndProgressKeepTheReaderOwnerAfterSwitchingLibraries() {
        val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val listener = Executors.newSingleThreadExecutor()
        val destination = File.createTempFile("reader-test-", ".pdf")
        val originalBase = Api.base
        val originalToken = Api.token
        try {
            val replies = listOf(
                Triple("401 Unauthorized", "application/json", "{}"),
                Triple("200 OK", "application/json", """{"id":7,"title":"Guide","format":"pdf","file":"/fresh.pdf"}"""),
                Triple("200 OK", "application/pdf", "first document"),
                Triple("200 OK", "application/json", "{}"),
                Triple("200 OK", "application/json", "{}"),
                Triple("200 OK", "application/pdf", "second document"),
            )
            val observed = listener.submit<List<Pair<String, String?>>> {
                replies.map { (status, type, response) ->
                    server.accept().use { socket ->
                        socket.soTimeout = 5000
                        val input = socket.getInputStream().bufferedReader()
                        val request = checkNotNull(input.readLine())
                        val headers = generateSequence { input.readLine()?.takeIf(String::isNotEmpty) }
                            .associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
                        repeat(headers["content-length"]?.toInt() ?: 0) { input.read() }
                        val output = socket.getOutputStream().bufferedWriter()
                        output.write("HTTP/1.1 $status\r\nContent-Type: $type\r\nContent-Length: ${response.length}\r\nConnection: close\r\n\r\n")
                        output.write(response)
                        output.flush()
                        request to headers["authorization"]
                    }
                }
            }
            val origin = "http://127.0.0.1:${server.localPort}"
            Api.base = origin
            Api.token = "first-profile"
            val book = BookDetail(7, "Guide", "pdf", file = "/expired.pdf")
            val bookSource = SourceConnection(MediaOwner("source-a", "profile-a", "book", "7"), origin, Api.token)
            val bookOwner = Api.mediaOwner("book", "7", bookSource)
            val comicOwner = Api.mediaOwner("comic", "7", bookSource.forMedia("comic", "7"))
            Api.base = "http://127.0.0.1:1"
            Api.token = "second-profile"
            runBlocking {
                Api.downloadPdf(book, destination, bookOwner)
                assertEquals("first document", destination.readText())
                Api.saveBookProgress(bookOwner, book.id, "2:0.5", 0.4)
                Api.saveComicPage(comicOwner, 7, 3)
                Api.base = origin
                Api.downloadPdf(book.copy(file = "/second.pdf"), destination)
                assertEquals("second document", destination.readText())
            }
            assertEquals(listOf(
                "GET /expired.pdf HTTP/1.1" to null,
                "GET /api/books/7 HTTP/1.1" to "Bearer first-profile",
                "GET /fresh.pdf HTTP/1.1" to null,
                "PUT /api/books/7/progress HTTP/1.1" to "Bearer first-profile",
                "PUT /api/comics/7/progress HTTP/1.1" to "Bearer first-profile",
                "GET /second.pdf HTTP/1.1" to null,
            ), observed.get(5, TimeUnit.SECONDS))
        } finally {
            Api.base = originalBase
            Api.token = originalToken
            destination.delete()
            server.close()
            listener.shutdownNow()
        }
    }
}
