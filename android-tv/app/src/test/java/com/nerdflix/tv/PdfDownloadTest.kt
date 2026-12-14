package com.nerdflix.tv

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
    fun rejectedLinkRenewsOnceAndTheNextReaderFetchesItsOwnBytes() {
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
                        val output = socket.getOutputStream().bufferedWriter()
                        output.write("HTTP/1.1 $status\r\nContent-Type: $type\r\nContent-Length: ${response.length}\r\nConnection: close\r\n\r\n")
                        output.write(response)
                        output.flush()
                        request to headers["authorization"]
                    }
                }
            }
            Api.base = "http://127.0.0.1:${server.localPort}"
            Api.token = "first-profile"
            val book = BookDetail(7, "Guide", "pdf", file = "/expired.pdf")
            runBlocking {
                Api.downloadPdf(book, destination)
                assertEquals("first document", destination.readText())
                Api.token = "second-profile"
                Api.downloadPdf(book.copy(file = "/second.pdf"), destination)
                assertEquals("second document", destination.readText())
            }
            assertEquals(listOf(
                "GET /expired.pdf HTTP/1.1" to null,
                "GET /api/books/7 HTTP/1.1" to "Bearer first-profile",
                "GET /fresh.pdf HTTP/1.1" to null,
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
