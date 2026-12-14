package com.nerdflix.host

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.media.MediaMetadataRetriever
import android.provider.DocumentsContract
import android.system.Os
import android.system.OsConstants
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

internal class HostDocuments(private val context: Context, recordingFolder: File? = null) {
    private val resolver get() = context.contentResolver
    private val mp4 = DocumentMp4(context)
    private val recordings = recordingFolder?.canonicalFile

    private class Inventory {
        val output = JSONArray()
        val directories = mutableSetOf<String>()
        private val started = SystemClock.elapsedRealtime()
        private var visited = 0

        fun next() {
            check(++visited <= 10_000 && SystemClock.elapsedRealtime() - started < 15_000)
        }
    }

    private fun entries(uri: Uri, source: Uri, depth: Int, scan: Inventory) {
        check(depth < 32 && scan.directories.add(DocumentsContract.getDocumentId(uri)))
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(source, DocumentsContract.getDocumentId(uri))
        val projection = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE)
        val cursor = resolver.query(children, projection, null, null, null) ?: error("Directory unavailable")
        cursor.use {
            while (it.moveToNext()) {
                scan.next()
                val id = it.getString(0)
                val name = it.getString(1) ?: error("Document listing is incomplete")
                val doc = DocumentsContract.buildDocumentUriUsingTree(source, id)
                if (it.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR) entries(doc, source, depth + 1, scan)
                else add(doc, id, name, scan.output)
            }
            check(!it.extras.getBoolean(DocumentsContract.EXTRA_LOADING) &&
                it.extras.getString(DocumentsContract.EXTRA_ERROR).isNullOrBlank())
        }
    }

    private fun add(document: Uri, key: String, name: String, output: JSONArray) {
        if (name.substringAfterLast('.', "").lowercase() !in
            setOf("mp4", "m4v", "mkv", "webm", "mov", "mp3", "flac", "m4a", "wav", "ogg", "opus", "aac")) return
        val descriptor = resolver.openAssetFileDescriptor(document, "r") ?: error("Media is unavailable")
        val entry = descriptor.use { asset ->
            val offset = asset.startOffset
            val length = asset.length
            check(offset >= 0 && length > 0 && offset <= Long.MAX_VALUE - length)
            Os.lseek(asset.fileDescriptor, offset, OsConstants.SEEK_SET)
            val retriever = MediaMetadataRetriever()
            val duration = try {
                retriever.setDataSource(asset.fileDescriptor, offset, length)
                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toDoubleOrNull()?.div(1000)
            } catch (_: RuntimeException) { null } finally { runCatching { retriever.release() } }
            JSONObject().put("key", key).put("name", name).put("length", length).put("duration", duration)
        }
        output.put(entry)
    }

    @Suppress("unused")
    fun inventory(source: String): String {
        val uri = Uri.parse(source)
        check(uri.scheme == "content" && resolver.persistedUriPermissions.any { it.uri == uri && it.isReadPermission })
        val scan = Inventory()
        if (DocumentsContract.isTreeUri(uri)) {
            val root = DocumentsContract.buildDocumentUriUsingTree(uri, DocumentsContract.getTreeDocumentId(uri))
            entries(root, uri, 0, scan)
        } else {
            val cursor = resolver.query(uri, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)
                ?: error("Document unavailable")
            val name = cursor.use { check(it.moveToFirst()); it.getString(0) }
            add(uri, "self", name, scan.output)
        }
        return scan.output.toString()
    }

    private fun documentUri(source: String, key: String): Uri {
        if (source == "recording:") {
            val directory = checkNotNull(recordings)
            check(key.endsWith(".ts") && !key.startsWith('.') && '/' !in key && '\\' !in key)
            val file = File(directory, key).canonicalFile
            check(file.parentFile == directory && file.name == key && file.isFile)
            return Uri.fromFile(file)
        }
        val uri = Uri.parse(source)
        check(uri.scheme == "content" && resolver.persistedUriPermissions.any { it.uri == uri && it.isReadPermission })
        return if (DocumentsContract.isTreeUri(uri)) DocumentsContract.buildDocumentUriUsingTree(uri, key)
            else uri.also { check(key == "self") }
    }

    @Suppress("unused")
    fun openRegion(source: String, key: String): LongArray {
        val asset = resolver.openAssetFileDescriptor(documentUri(source, key), "r") ?: error("Document unavailable")
        return asset.use {
            val offset = it.startOffset
            val length = it.length
            check(offset >= 0 && length > 0 && offset <= Long.MAX_VALUE - length)
            Os.lseek(it.fileDescriptor, offset, OsConstants.SEEK_SET)
            longArrayOf(it.parcelFileDescriptor.detachFd().toLong(), offset, length)
        }
    }

    @Suppress("unused")
    fun inspectVideo(source: String, key: String): String? =
        resolver.openAssetFileDescriptor(documentUri(source, key), "r")?.use { asset ->
            val tracks = documentTracks(asset) ?: return@use null
            JSONObject().put("video", when (tracks.video) {
                "video/avc" -> "h264"
                "video/hevc" -> "hevc"
                "video/x-vnd.on2.vp8" -> "vp8"
                "video/x-vnd.on2.vp9" -> "vp9"
                "video/av01" -> "av1"
                else -> "unknown"
            }).put("audio", tracks.audio?.let {
                when (it) {
                    "audio/mp4a-latm" -> "aac"
                    "audio/mpeg" -> "mp3"
                    "audio/opus" -> "opus"
                    "audio/flac" -> "flac"
                    "audio/ac3" -> "ac3"
                    "audio/eac3" -> "eac3"
                    else -> "unknown"
                }
            }).put("height", tracks.height).toString()
        }

    @Suppress("unused")
    fun prepareMp4(source: String, key: String, maxHeight: Int, encode: Boolean): String? {
        val uri = documentUri(source, key)
        return resolver.openAssetFileDescriptor(uri, "r")?.use { mp4.prepare(source, key, uri, maxHeight, encode, it) }
    }

    @Suppress("unused")
    fun openMp4(source: String, key: String, ticket: String): LongArray {
        documentUri(source, key)
        return mp4.open(source, key, ticket)
    }

    fun close() = mp4.close()
}
