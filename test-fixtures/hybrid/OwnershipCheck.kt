import com.nerdflix.host.MediaOwner
import com.nerdflix.host.SourceConnection
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.util.concurrent.atomic.AtomicInteger

fun main() {
    val a = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val b = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val countA = AtomicInteger()
    val countB = AtomicInteger()
    a.createContext("/api/media/1/progress") { exchange ->
        check(exchange.requestMethod == "PUT")
        check(exchange.requestHeaders.getFirst("Authorization") == "Bearer fixture-only-a")
        check(exchange.requestBody.use { it.reader().readText() } == """{"pos":12}""")
        countA.incrementAndGet()
        exchange.sendResponseHeaders(204, -1)
        exchange.close()
    }
    b.createContext("/api/media/1/progress") { exchange ->
        countB.incrementAndGet()
        exchange.sendResponseHeaders(204, -1)
        exchange.close()
    }
    a.start()
    b.start()
    try {
        val startedOnA = SourceConnection(MediaOwner("A", "primary", "movie", "1"), "http://127.0.0.1:${a.address.port}", "fixture-only-a")
        val current = SourceConnection(MediaOwner("B", "primary", "movie", "1"), "http://127.0.0.1:${b.address.port}", "fixture-only-b")
        check(current.owner.mediaId == startedOnA.owner.mediaId)
        check(current.owner != startedOnA.owner)
        startedOnA.request("PUT", "/api/media/${startedOnA.owner.mediaId}/progress", """{"pos":12}""")
        check(countA.get() == 1 && countB.get() == 0)
        check(runCatching { startedOnA.url(current.origin + "/api/media/1/progress") }.isFailure)
        println("Progress and credential stayed with the original fixture source")
    } finally {
        b.stop(0)
        a.stop(0)
    }
}
