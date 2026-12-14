package com.nerdflix.tv

import org.junit.Assert.assertEquals
import org.junit.Test

class CastTimelineTest {
    @Test
    fun hlsUsesTheServerOffsetAfterAClampedStart() {
        val timeline = CastTimeline(Playback("hls", "/index.m3u8", start = 85.0), 89.0)
        assertEquals(0L, timeline.receiverStartMs)
        assertEquals(85.0, timeline.position(0), 0.0)
        assertEquals(87.5, timeline.position(2500), 0.0)
        assertEquals(89.0, timeline.position(null), 0.0)
    }

    @Test
    fun missingHlsOffsetAndDirectPlaybackRemainCompatible() {
        val hls = CastTimeline(Playback("hls", "/index.m3u8"), 20.0)
        assertEquals(21.0, hls.position(1000), 0.0)
        val direct = CastTimeline(Playback("direct", "/clip.mp4"), 15.5)
        assertEquals(15500L, direct.receiverStartMs)
        assertEquals(16.0, direct.position(16000), 0.0)
        assertEquals(15.5, direct.position(-1), 0.0)
    }
}
