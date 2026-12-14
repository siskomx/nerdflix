package com.nerdflix.host

import android.content.Context
import android.media.MediaCodec
import android.media.MediaCodecInfo.CodecCapabilities
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

internal object AvcEncoderProbe {
    data class Result(val encoded: Boolean, val message: String)
    private const val width = 320
    private const val height = 240
    private const val frameRate = 15
    private const val frameCount = 12
    private const val minFreeBytes = 64L * 1024 * 1024
    private const val failure = "The device could not encode the H.264 test clip. Hosting uses direct play."

    suspend fun run(context: Context): Result = withContext(Dispatchers.IO) {
        val power = context.getSystemService(PowerManager::class.java)
        fun tooHot() = Build.VERSION.SDK_INT >= 29 &&
            (power?.currentThermalStatus ?: PowerManager.THERMAL_STATUS_NONE) >= PowerManager.THERMAL_STATUS_SEVERE

        if (context.noBackupFilesDir.usableSpace < minFreeBytes) {
            return@withContext Result(false, "Free at least 64 MiB before checking the encoder.")
        }
        if (tooHot()) return@withContext Result(false, "Let the device cool before checking the encoder.")

        val codecList = runCatching { MediaCodecList(MediaCodecList.REGULAR_CODECS) }.getOrNull()
            ?: return@withContext Result(false, failure)
        val expires = SystemClock.elapsedRealtime() + 4000
        val colors = listOf(CodecCapabilities.COLOR_FormatYUV420Planar, CodecCapabilities.COLOR_FormatYUV420SemiPlanar)
        for (color in colors) {
            ensureActive()
            val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height).apply {
                setInteger(MediaFormat.KEY_COLOR_FORMAT, color)
                setInteger(MediaFormat.KEY_BIT_RATE, 350_000)
                setInteger(MediaFormat.KEY_FRAME_RATE, frameRate)
                setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
            }
            val name = runCatching { codecList.findEncoderForFormat(format) }.getOrNull() ?: continue
            val passed = try {
                encode(name, format, expires) { !tooHot() && context.noBackupFilesDir.usableSpace >= minFreeBytes }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                false
            }
            if (passed) return@withContext Result(true, "The H.264 encoder produced a $width×$height test clip.")
            if (tooHot() || context.noBackupFilesDir.usableSpace < minFreeBytes) {
                return@withContext Result(false, "The encoder check stopped because of temperature or free space.")
            }
            if (SystemClock.elapsedRealtime() >= expires) break
        }
        Result(false, failure)
    }

    private suspend fun encode(name: String, format: MediaFormat, expires: Long, resourcesAvailable: () -> Boolean): Boolean {
        val codec = MediaCodec.createByCodecName(name)
        try {
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            codec.start()
            val info = MediaCodec.BufferInfo()
            val pixels = width * height
            val frame = ByteArray(pixels * 3 / 2) { 128.toByte() }
            var queued = 0
            var samples = 0
            var keyFrame = false
            while (SystemClock.elapsedRealtime() < expires && resourcesAvailable()) {
                coroutineContext.ensureActive()
                if (queued <= frameCount) {
                    val input = codec.dequeueInputBuffer(5000)
                    if (input >= 0) {
                        val end = queued == frameCount
                        if (!end) {
                            frame.fill((32 + queued * 8).toByte(), 0, pixels)
                            checkNotNull(codec.getInputBuffer(input)).apply { clear(); put(frame) }
                        }
                        codec.queueInputBuffer(input, 0, if (end) 0 else frame.size,
                            queued.toLong() * 1_000_000 / frameRate, if (end) MediaCodec.BUFFER_FLAG_END_OF_STREAM else 0)
                        queued++
                    }
                }
                val output = codec.dequeueOutputBuffer(info, 10_000)
                if (output >= 0) {
                    if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                        samples++
                        keyFrame = keyFrame || info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0
                    }
                    codec.releaseOutputBuffer(output, false)
                    if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return keyFrame && samples == frameCount
                }
            }
            return false
        } finally {
            codec.release()
        }
    }
}
