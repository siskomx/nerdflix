package com.nerdflix.tv

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import org.junit.Assert.assertEquals
import org.junit.Test

class HomeLayoutTest {
    @Test fun sharedHome() {
        val layout = checkNotNull(javaClass.getResourceAsStream("/home.json")).bufferedReader().use {
            Json { ignoreUnknownKeys = true }.decodeFromString<List<HomeSection>>(it.readText())
        }
        val items = (1..3).map { Item(it, "movie", "Movie $it") }
        val home = buildHome(layout, mapOf("continueWatching" to items.take(1),
            "recentlyAdded" to items.take(2), "movies" to items.takeLast(1), "history" to items.take(1)),
            listOf(Show("series", "Series")), listOf(Because("Pilot", items)),
            listOf(ListDetail(42, "Weekend", items)))
        assertEquals(listOf("Continue", "Because you watched Pilot", "Recently added", "Movies",
            "Shows", "Weekend", "History"), home.rows.map { it.title })
        assertEquals(items, home.lead)
        assertEquals(emptyList<HomeRow>(), buildHome(layout, emptyMap(), emptyList(), emptyList(), emptyList()).rows)
    }

    @Test fun oldServerAndMalformedRowsKeepValidMovies() {
        val json = Json { ignoreUnknownKeys = true }
        val fallback = listOf(HomeSection("movies", "Movies", true), HomeSection("shows", "Shows"))
        val fixture = checkNotNull(javaClass.getResourceAsStream("/home-partial.json")).bufferedReader().use {
            json.parseToJsonElement(it.readText()).jsonObject
        }
        val data = fixture.getValue("data").jsonObject
        val home = decodeHome(json, data, homeLayout(json, data, fallback), emptyList())
        assertEquals(json.decodeFromJsonElement<List<Int>>(fixture.getValue("featured")), home.lead.map { it.id })
        assertEquals(json.decodeFromJsonElement<List<String>>(fixture.getValue("titles")), home.rows.map { it.title })
        val malformed = json.parseToJsonElement("""{"layout":true}""").jsonObject
        assertEquals(fallback, homeLayout(json, malformed, fallback))
    }

    @Test fun continueExtrasUseNativeDestinationsAndStayOutOfFeatured() {
        val json = Json { ignoreUnknownKeys = true }
        val response = json.parseToJsonElement("""{
            "continueExtras": [
                {"type":"book","id":7,"title":"Same","sub":"Author","href":"#/book/7","pct":0.5},
                {"type":"podcast","id":7,"title":"Same","sub":"Show","href":"#/podcast/9","pct":0.2},
                {"type":"podcast","id":8,"title":"bad","sub":"Show","href":"#/podcast/other/9","pct":0.2},
                {"type":"unrecognized","id":1,"title":"bad","sub":"Other","href":"#/unrecognized/1","pct":0.2}
            ]
        }""").jsonObject
        val layout = listOf(HomeSection("continueWatching", "Continue", featured = true))
        val home = decodeHome(json, response, layout, emptyList())
        assertEquals("Continue", home.rows.single().title)
        assertEquals(listOf("book/7", "podcast/7"), home.rows.single().extras.map { it.key })
        assertEquals(listOf(7, 9), home.rows.single().extras.map { it.destination })
        assertEquals(emptyList<Item>(), home.lead)
        assertEquals(emptyList<HomeRow>(), decodeHome(json, response, emptyList(), emptyList()).rows)
    }

    @Test fun booksReadSharedChapterAndScrollPositions() {
        assertEquals(BookPosition(1, 0.25), BookPosition.from("1:0.25", 4))
        assertEquals(0.3125, BookPosition.from("1:0.25", 4).progress(4), 0.0001)
        assertEquals(BookPosition(1), BookPosition.from("1:bad", 4))
        assertEquals(BookPosition(0), BookPosition.from("9:0.5", 4))
    }
}
