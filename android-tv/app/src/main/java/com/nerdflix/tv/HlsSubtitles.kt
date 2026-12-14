package com.nerdflix.tv

import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.Consumer
import androidx.media3.common.util.UnstableApi
import androidx.media3.extractor.text.CuesWithTiming
import androidx.media3.extractor.text.DefaultSubtitleParserFactory
import androidx.media3.extractor.text.SubtitleParser

internal const val EXTERNAL_WEBVTT_ID = "nerdflix-external-webvtt"

/** Server WebVTT uses source time while Media3's HLS timeline starts at the session's seek point. */
@UnstableApi
internal class HlsSubtitleParserFactory(
    private val sourceStartUs: Long,
    private val delegate: SubtitleParser.Factory = DefaultSubtitleParserFactory(),
) : SubtitleParser.Factory by delegate {
    override fun create(format: Format): SubtitleParser {
        val parser = delegate.create(format)
        return if (format.id == EXTERNAL_WEBVTT_ID && format.sampleMimeType == MimeTypes.TEXT_VTT) {
            HlsSubtitleParser(parser, sourceStartUs)
        } else {
            parser
        }
    }
}

@UnstableApi
internal class HlsSubtitleParser(
    private val parser: SubtitleParser,
    private val sourceStartUs: Long,
) : SubtitleParser {
    override fun parse(
        data: ByteArray,
        offset: Int,
        length: Int,
        outputOptions: SubtitleParser.OutputOptions,
        output: Consumer<CuesWithTiming>,
    ) {
        val sourceOptions = when {
            outputOptions.startTimeUs == C.TIME_UNSET -> outputOptions
            outputOptions.outputAllCues -> SubtitleParser.OutputOptions.cuesAfterThenRemainingCuesBefore(
                outputOptions.startTimeUs + sourceStartUs,
            )
            else -> SubtitleParser.OutputOptions.onlyCuesAfter(outputOptions.startTimeUs + sourceStartUs)
        }
        parser.parse(data, offset, length, sourceOptions) { cues ->
            when {
                cues.startTimeUs == C.TIME_UNSET -> output.accept(cues)
                cues.endTimeUs != C.TIME_UNSET && cues.endTimeUs <= sourceStartUs -> Unit
                else -> {
                    val start = maxOf(0L, cues.startTimeUs - sourceStartUs)
                    val duration = if (cues.endTimeUs == C.TIME_UNSET) C.TIME_UNSET else cues.endTimeUs - sourceStartUs - start
                    output.accept(CuesWithTiming(cues.cues, start, duration))
                }
            }
        }
    }

    override fun getCueReplacementBehavior() = parser.cueReplacementBehavior

    override fun reset() = parser.reset()
}
