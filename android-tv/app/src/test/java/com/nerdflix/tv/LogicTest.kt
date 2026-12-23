package com.nerdflix.tv

import com.nerdflix.host.HostEntry
import com.nerdflix.host.MediaOwner
import com.nerdflix.host.SourceConnection
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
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

    @Test fun livePagesTrackServerOffsetsAndTotalsAcrossDuplicateRows() {
        fun channel(id: Int) = LiveChannel(id, id, name = "Channel $id")
        val first = LivePages().append(LiveGuide((1..300).map(::channel), total = 600))
        assertEquals(300, first.nextOffset)
        val end = first.append(LiveGuide((300..599).map(::channel), total = 600))
        assertEquals(null, end.nextOffset)
        assertEquals((1..599).toList(), end.channels.map { it.id })

        val legacy = LivePages().append(LiveGuide((1..300).map(::channel)))
        assertEquals(300, legacy.nextOffset)
        assertEquals(null, legacy.append(LiveGuide()).nextOffset)
        assertEquals(null, legacy.append(LiveGuide((1..300).map(::channel))).nextOffset)
    }

    @Test fun liveHistoryFollowsThePinnedServerAndProfileAcrossRoutes() {
        fun owner(server: String, profile: String, origin: String, credential: String) =
            Api.PlaybackOwner(credential, listOf(origin),
                SourceConnection(MediaOwner(server, profile, "live", "8"), origin, credential))

        val pinned = owner("a", "adult", "http://server-a:8090", "profile-a")
        assertEquals(pinned.liveProfile(), pinned.forMedia("live", "29").liveProfile())
        assertEquals(pinned.liveProfile(), owner("a", "adult", "https://server-a:8443", "new-token").liveProfile())
        assertNotEquals(pinned.liveProfile(), owner("a", "child", "http://server-a:8090", "profile-b").liveProfile())
        assertNotEquals(pinned.liveProfile(), owner("b", "adult", "http://server-a:8090", "profile-a").liveProfile())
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

    @Test fun missingFileSaysSo() {
        assertEquals("This file is not available on the server.", friendlyError("HTTP 410"))
    }
}

class SleepTimerTest {
    @org.junit.Test fun runsFromTheChoiceAndNotFromTheEpisode() {
        SleepTimer.set(30, now = 1_000)
        org.junit.Assert.assertEquals(10 * 60_000L, SleepTimer.left(1_000 + 20 * 60_000L))
        org.junit.Assert.assertEquals(0L, SleepTimer.left(Long.MAX_VALUE / 2))
        SleepTimer.set(SleepTimer.THIS_TITLE, now = 1_000)
        org.junit.Assert.assertNull(SleepTimer.left(2_000))
        SleepTimer.clear()
        org.junit.Assert.assertNull(SleepTimer.left(2_000))
    }
}

class ScreenCacheTest {
    @org.junit.Test fun belongsToOneProfile() {
        org.junit.Assert.assertNull(ScreenCache.get<String>("home", "a"))
        val before = Api.token
        try {
            Api.token = "a"
            ScreenCache.put("home", "A", "a")
            org.junit.Assert.assertEquals("A", ScreenCache.get<String>("home"))
            Api.token = "b"
            org.junit.Assert.assertNull(ScreenCache.get<String>("home"))
            ScreenCache.put("home", "late answer", "a")
            org.junit.Assert.assertNull(ScreenCache.get<String>("home"))
        } finally { Api.token = before }
    }
}
