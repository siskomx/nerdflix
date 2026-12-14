package com.nerdflix.tv

import com.nerdflix.host.LibraryNative
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Test

class CombinedJniTest {
    @Test
    fun nativeBatchMatchesGoldenOwnerOrderAndAction() {
        val library = System.getenv("NERDFLIX_TEST_LIBRARY_JNI")
        assumeTrue("Use a host JNI library for this test", !library.isNullOrBlank())
        System.load(checkNotNull(library))
        val fixture = checkNotNull(javaClass.getResourceAsStream("/hybrid/library-batch.json"))
            .bufferedReader().use { Json.parseToJsonElement(it.readText()).jsonObject }
        val request = fixture.getValue("request")
        val output = checkNotNull(LibraryNative.batch(request.toString()))
        val batch = Json.parseToJsonElement(output).jsonObject
        val recent = batch.getValue("rows").jsonArray.single {
            it.jsonObject.getValue("section").jsonPrimitive.content == "recent"
        }.jsonObject
        val groups = recent.getValue("groups").jsonArray
        val owners = groups.map { group ->
            group.jsonObject.getValue("variants").jsonArray.map { variant ->
                variant.jsonObject.getValue("reference").jsonObject.getValue("owner")
                    .jsonObject.getValue("serverId").jsonPrimitive.content
            }
        }
        val expected = fixture.getValue("expected").jsonObject
        assertEquals(expected.getValue("recentOwners").jsonArray.map { ownersRow ->
            ownersRow.jsonArray.map { it.jsonPrimitive.content }
        }, owners)
        assertEquals(expected.getValue("selected"), groups[1].jsonObject.getValue("selected"))
        assertEquals(request.jsonObject.getValue("action"), batch.getValue("action"))
        assertEquals("malformed_request", Json.parseToJsonElement(checkNotNull(LibraryNative.batch("!")))
            .jsonObject.getValue("error").jsonPrimitive.content)
    }
}
