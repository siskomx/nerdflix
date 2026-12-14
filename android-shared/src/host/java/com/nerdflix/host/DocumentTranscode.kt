package com.nerdflix.host

import android.content.Context
import android.content.res.AssetFileDescriptor
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.Presentation
import androidx.media3.transformer.Composition
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.Transformer
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal data class DocumentTracks(val video: String, val audio: String?, val height: Int)

internal fun documentTracks(input: AssetFileDescriptor): DocumentTracks? {
    val extractor = MediaExtractor()
    try {
        extractor.setDataSource(input.fileDescriptor, input.startOffset, input.length)
        if (extractor.trackCount !in 1..2) return null
        val formats = List(extractor.trackCount, extractor::getTrackFormat)
        val video = formats.singleOrNull { it.getString(MediaFormat.KEY_MIME)?.startsWith("video/") == true } ?: return null
        val audio = formats.firstOrNull { it !== video }?.getString(MediaFormat.KEY_MIME)
        if (formats.size == 2 && audio?.startsWith("audio/") != true) return null
        val rotation = if (video.containsKey(MediaFormat.KEY_ROTATION)) video.getInteger(MediaFormat.KEY_ROTATION) else 0
        val height = video.getInteger(if (rotation == 90 || rotation == 270) MediaFormat.KEY_WIDTH else MediaFormat.KEY_HEIGHT)
        if (height <= 0) return null
        return DocumentTracks(checkNotNull(video.getString(MediaFormat.KEY_MIME)), audio, height)
    } finally {
        extractor.release()
    }
}

@OptIn(UnstableApi::class)
internal fun transcodeDocument(
    context: Context, uri: Uri, output: File, targetHeight: Int?, expires: Long, resourcesAvailable: () -> Boolean,
): Boolean {
    val thread = HandlerThread("nerdflix-document-encode").apply { start() }
    val handler = Handler(thread.looper)
    val complete = CountDownLatch(1)
    val succeeded = AtomicBoolean()
    val cancelled = AtomicBoolean()
    // Transformer is created, started and cancelled on the same looper.
    var transformer: Transformer? = null
    handler.post {
        if (cancelled.get()) return@post
        try {
            val item = EditedMediaItem.Builder(MediaItem.fromUri(uri))
            if (targetHeight != null) item.setEffects(Effects(emptyList(), listOf(Presentation.createForHeight(targetHeight))))
            transformer = Transformer.Builder(context)
                .setLooper(thread.looper)
                .setVideoMimeType(MimeTypes.VIDEO_H264)
                .setAudioMimeType(MimeTypes.AUDIO_AAC)
                .addListener(object : Transformer.Listener {
                    override fun onCompleted(composition: Composition, exportResult: ExportResult) {
                        succeeded.set(true)
                        complete.countDown()
                    }

                    override fun onError(composition: Composition, exportResult: ExportResult, exportException: ExportException) {
                        complete.countDown()
                    }
                })
                .build()
            transformer?.start(item.build(), output.path)
        } catch (_: Exception) {
            complete.countDown()
        }
    }
    try {
        while (SystemClock.elapsedRealtime() < expires && resourcesAvailable()) {
            if (complete.await(150, TimeUnit.MILLISECONDS)) return succeeded.get() && resourcesAvailable()
        }
        return false
    } finally {
        cancelled.set(true)
        handler.post {
            try {
                if (complete.count > 0) transformer?.cancel()
            } finally {
                thread.quitSafely()
            }
        }
        thread.join(2000)
    }
}
