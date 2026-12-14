package com.nerdflix.tv

import com.nerdflix.host.HostEntry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LogicTest {
    @Test
    fun deviceDiscoveryExcludesOnlyCurrentLanEndpoint() {
        val original = "192.168.4.11:8090"
        val replacement = "192.168.4.12:8090"
        try {
            HostEntry.rememberLanAddress(original)
            assertTrue(HostEntry.isOwnLanAddress(original))
            assertFalse(HostEntry.isOwnLanAddress("192.168.4.11:8080"))
            assertFalse(HostEntry.isOwnLanAddress(replacement))

            HostEntry.rememberLanAddress(replacement)
            assertTrue(HostEntry.isOwnLanAddress(replacement))
            assertFalse(HostEntry.isOwnLanAddress(original))

            HostEntry.rememberLanAddress(null)
            assertFalse(HostEntry.isOwnLanAddress(replacement))
        } finally {
            HostEntry.rememberLanAddress(null)
        }
    }

    private fun ch(id: Int, number: Int, label: String = "", group: String? = null) = LiveChannel(id, number, label, "ch$id", group = group)
    private val chans = listOf(ch(1, 2, "2.1", "News"), ch(2, 241, group = "Sport"), ch(3, 7, group = "Sport"), ch(4, 9, group = "Kids"))

    @Test fun zapAllUsesEveryChannel() = assertEquals(chans, zapPool(chans, "All", emptyList(), 1))

    @Test fun zapFavouritesKeepsTheCurrentChannel() =
        assertEquals(listOf(2, 3), zapPool(chans, "Favourites", listOf("l3"), 2).map { it.id })

    @Test fun zapGroupKeepsTheCurrentChannel() =
        assertEquals(listOf(1, 2, 3), zapPool(chans, "Sport", emptyList(), 1).map { it.id })

    @Test fun zapPoolOfOneFallsBackToEverything() =
        assertEquals(chans, zapPool(chans, "Kids", emptyList(), 4))

    @Test fun typedNumberMatchesNumberOrLabelDigits() {
        assertEquals(2, tuneTarget(chans, "241", null)?.id)
        assertEquals(1, tuneTarget(chans, "21", null)?.id) // label 2.1
        assertEquals(3, tuneTarget(chans, "007", null)?.id) // leading zeros
        assertNull(tuneTarget(chans, "999", null))
    }

    @Test fun zeroIsTheLastChannel() {
        assertEquals(3, tuneTarget(chans, "0", 3)?.id)
        assertNull(tuneTarget(chans, "0", null))
    }

    private fun ep(id: Int, s: Int, e: Int, p: Progress? = null) = Item(id, "episode", "Show", season = s, episode = e, progress = p)
    private val seasons = listOf(Season(1, listOf(ep(1, 1, 1), ep(2, 1, 2))), Season(2, listOf(ep(3, 2, 1))))
    private fun withProgress(vararg p: Pair<Int, Progress>): List<Season> =
        seasons.map { s -> Season(s.season, s.episodes.map { e -> p.firstOrNull { it.first == e.id }?.let { e.copy(progress = it.second) } ?: e }) }

    @Test fun untouchedShowPlaysTheFirstEpisode() = assertEquals(ShowTarget(seasons[0].episodes[0], "Play"), showTarget(seasons))

    @Test fun episodeInProgressResumes() {
        val t = showTarget(withProgress(1 to Progress(pos = 100.0, watched = true), 2 to Progress(pos = 300.0, resumable = true)))!!
        assertEquals(2, t.episode.id); assertEquals("Resume", t.action)
    }

    @Test fun finishedEpisodePlaysTheNextAcrossSeasons() {
        val t = showTarget(withProgress(1 to Progress(watched = true), 2 to Progress(watched = true)))!!
        assertEquals(3, t.episode.id); assertEquals("Play next", t.action)
    }

    @Test fun finishedShowPlaysAgainFromTheStart() {
        val t = showTarget(withProgress(1 to Progress(watched = true), 2 to Progress(watched = true), 3 to Progress(watched = true)))!!
        assertEquals(1, t.episode.id); assertEquals("Play again", t.action)
    }

    @Test fun emptyShowHasNoTarget() = assertNull(showTarget(emptyList()))

    @Test fun subnetScanCoversTheOtherHostsOfTheLan() {
        val h = subnetHosts("192.168.1.114")
        assertEquals(253, h.size)
        assertEquals("192.168.1.1", h.first()); assertEquals("192.168.1.254", h.last())
        assertEquals(false, "192.168.1.114" in h)
        assertEquals(emptyList<String>(), subnetHosts("fe80::1"))
        assertEquals(emptyList<String>(), subnetHosts("300.1.1.1"))
    }

    @Test fun vizStylesCycleAndAutoRotates() {
        assertEquals("bars", nextVizStyle("auto")); assertEquals("auto", nextVizStyle("hearts"))
        assertEquals("birthday", nextVizStyle("cozy"))
        assertEquals("bars", autoVizStyle(0)); assertEquals("mirror", autoVizStyle(25_000)); assertEquals("aurora", autoVizStyle(125_000)); assertEquals("night", autoVizStyle(200_000)); assertEquals("dancer", autoVizStyle(225_000)); assertEquals("cozy", autoVizStyle(250_000)); assertEquals("bars", autoVizStyle(275_000)); assertEquals("christmas", autoVizStyle(275_000, listOf("christmas")))
        assertEquals(listOf("christmas"), seasonalStyles(12, 25)); assertEquals(listOf("fireworks"), seasonalStyles(1, 1)); assertEquals(listOf("hearts"), seasonalStyles(2, 14)); assertEquals(listOf("halloween"), seasonalStyles(10, 31)); assertEquals(emptyList<String>(), seasonalStyles(6, 15))
    }

    @Test fun fallbacksKeepEveryOtherKnownAddress() {
        val lan = "http://192.168.1.20:8080"; val pub = "https://media.example.com:8443"
        assertEquals(listOf(lan), fallbacksAfterSwitch(lan, pub, listOf(pub)))
        assertEquals(listOf(pub), fallbacksAfterSwitch(lan, lan, emptyList(), listOf(lan + "/", pub, "javascript:1")))
    }

    @Test fun remainingLabelPicksTheUnit() {
        assertEquals("1h 12m left", remainingLabel(4350.0)); assertEquals("12 min left", remainingLabel(720.0)); assertEquals("40 s left", remainingLabel(40.0)); assertEquals("0 s left", remainingLabel(-5.0))
    }
}
