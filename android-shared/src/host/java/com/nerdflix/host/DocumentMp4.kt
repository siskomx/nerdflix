package com.nerdflix.host

import android.content.Context
import android.content.res.AssetFileDescriptor
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.PowerManager
import android.os.SystemClock
import android.net.Uri
import android.system.Os
import java.io.File
import java.nio.ByteBuffer
import java.util.UUID
import java.util.concurrent.locks.ReentrantLock
import kotlinx.coroutines.runBlocking

internal class DocumentMp4(private val context: Context) {
    private data class Origin(val source: String, val key: String, val maxHeight: Int, val encode: Boolean, val offset: Long,
        val length: Long, val inode: Long, val modified: Long)
    private data class Copy(val origin: Origin, val file: File, val expiry: Long)

    private val entries = mutableMapOf<String, Copy>()
    private val lock = ReentrantLock()
    @Volatile private var closed = false
    private val directory = File(context.cacheDir, "host-remux").apply { mkdirs() }
    private val reserve = 64L * 1024 * 1024
    private val maxBytes = 2L * 1024 * 1024 * 1024
    private val ttl = 6 * 3_600_000L
    private var encoderVerified = false

    fun prepare(source: String, key: String, uri: Uri, maxHeight: Int, encode: Boolean, input: AssetFileDescriptor): String? {
        if (!lock.tryLock()) return null
        try {
            val expiry = SystemClock.elapsedRealtime() + if (encode) 25_000 else 7000
            val length = input.length
            val stat = Os.fstat(input.fileDescriptor)
            val origin = Origin(source, key, maxHeight, encode, input.startOffset, length, stat.st_ino, stat.st_mtime)
            val committedBytes = synchronized(entries) {
                if (closed) return null
                val now = SystemClock.elapsedRealtime()
                entries.values.removeAll { copy ->
                    val invalid = copy.expiry <= now || !copy.file.isFile
                    if (invalid) copy.file.delete()
                    invalid
                }
                entries.entries.firstOrNull { it.value.origin == origin }?.let { entry ->
                    entry.setValue(entry.value.copy(expiry = now + ttl))
                    return entry.key
                }
                entries.values.sumOf { it.file.length() }
            }
            if (closed || length !in 1..(maxBytes - committedBytes) ||
                directory.usableSpace < length + reserve || !resourcesAvailable()) return null
            val destination = File.createTempFile("clip-", ".mp4", directory)
            var registered = false
            try {
                val ready = if (encode) {
                    val tracks = documentTracks(input) ?: return null
                    if (!encoderVerified) {
                        encoderVerified = runBlocking { AvcEncoderProbe.run(context).encoded }
                        if (!encoderVerified) return null
                    }
                    val targetHeight = maxHeight.takeIf { it > 0 && tracks.height > it }
                    transcodeDocument(context, uri, destination, targetHeight, expiry, ::resourcesAvailable) &&
                        validExport(destination, maxHeight, tracks.audio != null)
                } else copy(input, destination, maxHeight, expiry)
                if (!ready) return null
                val bytes = destination.length()
                if (bytes !in 1..(maxBytes - committedBytes)) return null
                synchronized(entries) {
                    if (closed) return null
                    val ticket = UUID.randomUUID().toString().replace("-", "")
                    entries[ticket] = Copy(origin, destination, SystemClock.elapsedRealtime() + ttl)
                    registered = true
                    return ticket
                }
            } finally {
                if (!registered) destination.delete()
            }
        } finally {
            lock.unlock()
        }
    }

    private fun validExport(file: File, maxHeight: Int, hasAudio: Boolean): Boolean =
        AssetFileDescriptor(ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY), 0, file.length()).use {
            val tracks = documentTracks(it) ?: return@use false
            tracks.video == MediaFormat.MIMETYPE_VIDEO_AVC &&
                tracks.audio == (if (hasAudio) MediaFormat.MIMETYPE_AUDIO_AAC else null) &&
                (maxHeight <= 0 || tracks.height <= maxHeight)
        }

    fun open(source: String, key: String, ticket: String): LongArray = synchronized(entries) {
        val copy = checkNotNull(entries[ticket]?.takeIf {
            !closed && it.origin.source == source && it.origin.key == key && it.expiry > SystemClock.elapsedRealtime()
        })
        ParcelFileDescriptor.open(copy.file, ParcelFileDescriptor.MODE_READ_ONLY).use {
            val size = it.statSize
            check(size > 0)
            longArrayOf(it.detachFd().toLong(), 0, size)
        }
    }

    fun close() = synchronized(entries) {
        closed = true
        for (copy in entries.values) copy.file.delete()
        entries.clear()
    }

    private fun resourcesAvailable(): Boolean {
        if (closed || directory.usableSpace < reserve) return false
        if (Build.VERSION.SDK_INT < 29) return true
        val power = context.getSystemService(PowerManager::class.java)
        return (power?.currentThermalStatus ?: PowerManager.THERMAL_STATUS_NONE) < PowerManager.THERMAL_STATUS_SEVERE
    }

    private fun copy(input: AssetFileDescriptor, output: File, maxHeight: Int, expiry: Long): Boolean {
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(input.fileDescriptor, input.startOffset, input.length)
            if (extractor.trackCount !in 1..2) return false
            val tracks = List(extractor.trackCount, extractor::getTrackFormat)
            val video = tracks.indexOfFirst { it.getString(MediaFormat.KEY_MIME) == MediaFormat.MIMETYPE_VIDEO_AVC }
            if (video == -1 || tracks.indices.any {
                it != video && tracks[it].getString(MediaFormat.KEY_MIME) != MediaFormat.MIMETYPE_AUDIO_AAC
            }) return false
            val videoFormat = tracks[video]
            val height = videoFormat.getInteger(MediaFormat.KEY_HEIGHT)
            val rotation = if (videoFormat.containsKey(MediaFormat.KEY_ROTATION)) videoFormat.getInteger(MediaFormat.KEY_ROTATION) else 0
            val displayedHeight = if (rotation == 90 || rotation == 270) videoFormat.getInteger(MediaFormat.KEY_WIDTH) else height
            if (displayedHeight <= 0 || maxHeight > 0 && displayedHeight > maxHeight) return false
            val muxer = MediaMuxer(output.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            try {
                if (rotation in listOf(90, 180, 270)) muxer.setOrientationHint(rotation)
                val indexes = tracks.map(muxer::addTrack)
                tracks.indices.forEach(extractor::selectTrack)
                muxer.start()
                val buffer = ByteBuffer.allocateDirect(4 * 1024 * 1024)
                val info = MediaCodec.BufferInfo()
                val sampleCounts = IntArray(tracks.size)
                var videoSync = false
                var samples = 0
                while (extractor.sampleTrackIndex >= 0) {
                    if (SystemClock.elapsedRealtime() >= expiry || closed) return false
                    if (samples++ % 128 == 0 && !resourcesAvailable()) return false
                    val track = extractor.sampleTrackIndex
                    val flags = extractor.sampleFlags
                    if (flags and (MediaExtractor.SAMPLE_FLAG_ENCRYPTED or MediaExtractor.SAMPLE_FLAG_PARTIAL_FRAME) != 0) return false
                    buffer.clear()
                    val bytes = extractor.readSampleData(buffer, 0)
                    if (bytes !in 1..buffer.capacity()) return false
                    val sync = flags and MediaExtractor.SAMPLE_FLAG_SYNC != 0
                    val time = extractor.sampleTime
                    if (time < 0) return false
                    info.set(0, bytes, time, if (sync) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0)
                    muxer.writeSampleData(indexes[track], buffer, info)
                    if (track == video && sync) videoSync = true
                    sampleCounts[track]++
                    extractor.advance()
                }
                muxer.stop()
                return videoSync && sampleCounts.all { it > 0 }
            } finally {
                muxer.release()
            }
        } finally {
            extractor.release()
        }
    }
}
