package com.nerdflix.tv

import com.nerdflix.host.combinedRequest

import com.nerdflix.host.CombinedSource
import com.nerdflix.host.RegisteredProfile
import com.nerdflix.host.RegisteredServer
import com.nerdflix.host.combinedSources
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class CombinedProfileTest {
    @Test
    fun leavingResultsClosesTheInFlightRequestToTheSlowLibrary() {
        val loopback = InetAddress.getByName("127.0.0.1")
        ServerSocket(0, 4, loopback).use { slow ->
            ServerSocket(0, 4, loopback).use { fast ->
                slow.soTimeout = 5000
                fast.soTimeout = 5000
                val accepted = CountDownLatch(1)
                val executor = Executors.newFixedThreadPool(2)
                try {
                    val slowClosed = executor.submit<Int> {
                        slow.accept().use { socket ->
                            socket.soTimeout = 3000
                            val request = socket.getInputStream().bufferedReader()
                            while (!request.readLine().isNullOrEmpty()) { }
                            socket.getOutputStream().write(
                                "HTTP/1.1 200 OK\r\nContent-Length: 15\r\nConnection: close\r\n\r\npartial".toByteArray(),
                            )
                            accepted.countDown()
                            request.read()
                        }
                    }
                    val fastReplied = executor.submit {
                        fast.accept().use { socket ->
                            socket.soTimeout = 3000
                            val request = socket.getInputStream().bufferedReader()
                            while (!request.readLine().isNullOrEmpty()) { }
                            check(accepted.await(2, TimeUnit.SECONDS))
                            socket.getOutputStream().write(
                                "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nready".toByteArray(),
                            )
                        }
                    }
                    fun source(label: String, server: ServerSocket): CombinedSource {
                        val profile = RegisteredProfile(label, label, "fixture-$label")
                        val byOrigin = RegisteredServer(label, label, "http://127.0.0.1:${server.localPort}",
                            false, profiles = listOf(profile), selectedProfile = profile.id)
                        return CombinedSource(label, checkNotNull(byOrigin.session()))
                    }
                    val slowSource = source("slow", slow)
                    val fastSource = source("fast", fast)
                    val first = runBlocking {
                        withTimeout(2500) {
                            combinedSources(listOf(slowSource, fastSource)) {
                                it.combinedRequest("GET", "/api/home")
                            }.first()
                        }
                    }
                    assertEquals(fastSource, first.source)
                    assertEquals("ready", first.data)
                    fastReplied.get(1, TimeUnit.SECONDS)
                    assertEquals(-1, slowClosed.get(1, TimeUnit.SECONDS))
                } finally {
                    executor.shutdownNow()
                }
            }
        }
    }

    @Test
    fun combinedAccessUsesTheExplicitDeviceProfileWithoutAnAdminQuery() {
        ServerSocket(0, 4, InetAddress.getByName("127.0.0.1")).use { server ->
            server.soTimeout = 5000
            val executor = Executors.newSingleThreadExecutor()
            try {
                val replies = listOf(
                    "200 OK" to """{"profile":2,"profileKids":false,"locked":false}""",
                    "200 OK" to """{"profile":3,"profileKids":true,"locked":false}""",
                    "200 OK" to """{"profile":4,"profileKids":false,"locked":true}""",
                    "403 Forbidden" to """{"error":"wrong PIN"}""",
                    "200 OK" to """{"ok":true}""",
                )
                val observed = executor.submit<List<Triple<String, String?, String>>> {
                    replies.map { (status, json) ->
                        server.accept().use { socket ->
                            socket.soTimeout = 5000
                            val input = socket.getInputStream().bufferedReader()
                            val request = checkNotNull(input.readLine())
                            val headers = generateSequence { input.readLine()?.takeIf(String::isNotEmpty) }
                                .associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
                            val body = buildString {
                                repeat(headers["content-length"]?.toInt() ?: 0) { append(input.read().toChar()) }
                            }
                            val bytes = json.toByteArray()
                            val output = socket.getOutputStream()
                            output.write("HTTP/1.1 $status\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
                            output.write(bytes)
                            Triple(request, headers["authorization"], body)
                        }
                    }
                }
                val profiles = listOf(
                    RegisteredProfile("Adult", "adult", "fixture-adult"),
                    RegisteredProfile("Child", "child", "fixture-child"),
                    RegisteredProfile("PIN", "locked", "fixture-locked"),
                )
                val library = RegisteredServer("server", "Fixture", "http://127.0.0.1:${server.localPort}",
                    false, profiles = profiles, selectedProfile = "child")
                runBlocking {
                    assertEquals(CombinedAccess.Open, combinedAccess(checkNotNull(library.session("adult"))))
                    assertEquals(CombinedAccess.Unavailable, combinedAccess(checkNotNull(library.session())))
                    val locked = checkNotNull(library.session("locked"))
                    assertEquals(CombinedAccess.PinRequired, combinedAccess(locked))
                    assertNull(CombinedPinGrant.verify(locked, "4321"))
                    assertSame(locked, CombinedPinGrant.verify(locked, "1234")?.session)
                }
                assertEquals(
                    profiles.map { Triple("GET /api/me HTTP/1.1", "Bearer ${it.credential}", "") } +
                        listOf("4321", "1234").map { Triple("POST /api/profile/pin/verify HTTP/1.1", "Bearer fixture-locked", """{"pin":"$it"}""") },
                    observed.get(5, TimeUnit.SECONDS),
                )
            } finally {
                executor.shutdownNow()
            }
        }
    }
}
