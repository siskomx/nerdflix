import com.nerdflix.host.CombinedSource
import com.nerdflix.host.MediaOwner
import com.nerdflix.host.SourceConnection
import com.nerdflix.host.combinedSources
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.net.ServerSocket
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking

fun main() = runBlocking {
    val active = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    val absentPort = ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1")).use { it.localPort }
    active.createContext("/api/home") { exchange ->
        check(exchange.requestHeaders.getFirst("Authorization") == "Bearer a")
        val data = "Generated movie from A".toByteArray()
        exchange.sendResponseHeaders(200, data.size.toLong())
        exchange.responseBody.use { it.write(data) }
    }
    active.start()
    try {
        val a = CombinedSource("A", SourceConnection(MediaOwner("A", "profile", "browse", ""), "http://127.0.0.1:${active.address.port}", "a"))
        val b = CombinedSource("B", SourceConnection(MediaOwner("B", "profile", "browse", ""), "http://127.0.0.1:$absentPort", "b"))
        val results = combinedSources(listOf(a, b)) { it.request("GET", "/api/home") }.toList()
        check(results.size == 2)
        check(results.single { it.source == a }.data == "Generated movie from A")
        check(results.single { it.source == b }.data == null)
        println("Combined library retained the available fixture when its peer was offline")
    } finally { active.stop(0) }
}
