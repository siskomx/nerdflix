package com.nerdflix.tv

import androidx.media3.common.Format
import androidx.media3.common.util.Consumer
import androidx.media3.common.util.UnstableApi
import androidx.media3.extractor.text.CuesWithTiming
import androidx.media3.extractor.text.SubtitleParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

@UnstableApi
class HlsSubtitlesTest {
    private val source = object : SubtitleParser {
        lateinit var options: SubtitleParser.OutputOptions
        var wasReset = false

        override fun parse(
            data: ByteArray,
            offset: Int,
            length: Int,
            outputOptions: SubtitleParser.OutputOptions,
            output: Consumer<CuesWithTiming>,
        ) {
            options = outputOptions
            listOf(
                CuesWithTiming(emptyList(), 1_000_000, 2_000_000),
                CuesWithTiming(emptyList(), 10_000_000, 6_000_000),
                CuesWithTiming(emptyList(), 20_000_000, 3_000_000),
            ).forEach(output::accept)
        }

        override fun getCueReplacementBehavior() = Format.CUE_REPLACEMENT_BEHAVIOR_MERGE

        override fun reset() {
            wasReset = true
        }
    }

    @Test
    fun dropsExpiredCuesAndKeepsAnActiveCueAtSessionStart() {
        val parser = HlsSubtitleParser(source, 12_000_000)
        val emitted = mutableListOf<Pair<Long, Long>>()
        parser.parse(byteArrayOf(), 0, 0, SubtitleParser.OutputOptions.allCues()) {
            emitted += it.startTimeUs to it.durationUs
        }
        assertEquals(listOf(0L to 4_000_000L, 8_000_000L to 3_000_000L), emitted)
    }

    @Test
    fun translatesLaterSeekAndDelegatesReset() {
        val parser = HlsSubtitleParser(source, 12_000_000)
        parser.parse(byteArrayOf(), 0, 0, SubtitleParser.OutputOptions.cuesAfterThenRemainingCuesBefore(2_000_000)) {}
        assertEquals(14_000_000L, source.options.startTimeUs)
        assertTrue(source.options.outputAllCues)
        assertEquals(Format.CUE_REPLACEMENT_BEHAVIOR_MERGE, parser.cueReplacementBehavior)
        parser.reset()
        assertTrue(source.wasReset)
    }
}
